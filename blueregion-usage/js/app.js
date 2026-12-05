/**
 * 视图切换、数据编排、手动刷新
 * 视图：#view-onboarding（引导）/ #view-panel（面板）
 * token 口径：req_tokens 含缓存命中（OpenAI 规范），展示拆分为
 *   输入（缓存未命中）= req_tokens - cached_tokens、输入（缓存命中）、输出
 * Credit 口径：服务端计量 —— by-model 行级 credit 直读（折后单价×分类 token，
 *   按日生效价分段求和，价目/折扣不出服务端）；趋势图优先用 daily-credit 的逐日值
 *   （与横轴同范围），旧后端无该端点时回退本月 by-model 的 daily[].credit；
 *   行无 credit（旧后端）时回退逐日分段：每日总 Tokens × 当日生效系数 ÷ 百万，
 *   系数版本历史来自 /v1/models 的 credit_history（[from, 下一条 from) 区间生效）；
 *   再无历史（旧目录）时回退 总量 × 当前系数；均无返回 null（展示 --）
 */
(function () {
  'use strict';

  var C = window.BRU.config;
  var F = window.BRU.format;
  var API = window.BRU.api;
  var CH = window.BRU.charts;

  // Promise.allSettled 兜底（ES2020 特性，老内核降级为等价实现）
  // 注意: 原生方法必须保持 this=Promise 调用，不能直接解构引用
  var allSettled = Promise.allSettled
    ? function (arr) { return Promise.allSettled(arr); }
    : function (arr) {
    return Promise.all(arr.map(function (p) {
      return p.then(
        function (v) { return { status: 'fulfilled', value: v }; },
        function (e) { return { status: 'rejected', reason: e }; }
      );
    }));
  };

  // 周期语义：今日/本周/本月均为日历对齐（后端按 UTC+8 切分）。
  // KPI 用 summary(window)（含环比 compare）；daily 供趋势图（本周=周一至今、本月=1日至今）；
  // performance 的 hours = 周期起点至今的小时数（向上取整）；今日额外拉 hourly 分时
  function periodParams(key) {
    var now = new Date();
    if (key === 'week') {
      var wd = (now.getDay() + 6) % 7;  // 周一=0 … 周日=6
      return { window: 'week', days: wd + 1, hours: wd * 24 + now.getHours() + 1 };
    }
    if (key === 'month') {
      var dom = now.getDate();
      return { window: 'month', days: dom, hours: (dom - 1) * 24 + now.getHours() + 1 };
    }
    return { window: 'today', days: null, hours: 24 };
  }

  // 后端 compare.window -> 展示文案
  var COMPARE_LABELS = { yesterday: '较昨日', prev_week: '较上周', prev_month: '较上月' };

  var state = {
    cfg: null,              // 生效配置
    consumer: '',           // 网关注入的消费者 ID（/v1/models 回显）
    modelCatalog: [],       // 网关可用模型列表 [{id, name, credit, creditHistory}]（系数仅旧计量回退用）
    creditMap: {},          // 模型 id -> 当前生效 Credit 系数（旧后端回退计量用；null = 未提供）
    creditHistMap: {},      // 模型 id -> [{from, credit}] 系数版本历史（旧后端回退计量用）
    catalogSyncedAt: null,  // 模型目录最近一次成功同步时间（Date，来自缓存或本次请求）
    catalogSort: 'credit-asc', // 可用模型目录排序三态（none / model-asc / model-desc / credit-asc / credit-desc）
    catalogQuery: '',       // 可用模型目录本地模糊搜索关键词（仅前端过滤，不发请求）
    period: 'today',
    cooldownTimer: null,
    cooldownLeft: 0,
    consecutiveFails: 0,    // 连续失败次数
    inFlight: false,
    tableRows: [],          // 明细表当前数据
    tableSort: { key: 'total_tokens', dir: -1 },
    cache: { trend: null, trendPeriod: null, creditTrend: null, creditTrendPeriod: null, hourly: null, hourlyCredit: null, model: null, provider: null, byModelMonth: null } // 主题切换重建图表用
  };

  // ---------- 本地缓存（window.BRU.cache）----------
  // 网关 403（Key 超量临时封禁）等异常时回退最近一次成功快照：
  // 目录/.consumer 无 TTL 长期有效；用量快照按 period:endpoint 存储，超 30 天丢弃。
  var CACHE = window.BRU.cache;

  // ---------- DOM 工具 ----------
  function $(id) { return document.getElementById(id); }
  function show(el) { el.classList.remove('hidden'); }
  function hide(el) { el.classList.add('hidden'); }

  /** 卡片状态层：loading / empty / error / ready */
  function setCardState(cardEl, st, msg, retryFn) {
    var layer = cardEl.querySelector('.card-state');
    if (!layer) return;
    layer.className = 'card-state state-' + st;
    if (st === 'ready') { layer.innerHTML = ''; hide(layer); return; }
    show(layer);
    if (st === 'loading') {
      layer.innerHTML = '<div class="skeleton"></div><div class="skeleton sk-60"></div><div class="skeleton sk-40"></div>';
    } else if (st === 'empty') {
      layer.innerHTML = '<div class="state-text">该周期暂无调用记录</div>';
    } else if (st === 'error') {
      layer.innerHTML = '';
      var div = document.createElement('div');
      div.className = 'state-text state-error-text';
      div.textContent = msg || '加载失败';
      var btn = document.createElement('button');
      btn.className = 'btn btn-sm';
      btn.textContent = '重试';
      btn.addEventListener('click', retryFn || loadAll);
      layer.appendChild(div);
      layer.appendChild(btn);
    }
  }

  // ---------- 主题 ----------
  var mediaDark = window.matchMedia ? window.matchMedia('(prefers-color-scheme: dark)') : null;

  function resolveTheme() {
    var t = (state.cfg && state.cfg.theme) || 'auto';
    if (t === 'auto') return (mediaDark && mediaDark.matches) ? 'dark' : 'light';
    return t;
  }

  function applyTheme(rebuild) {
    document.documentElement.setAttribute('data-theme', resolveTheme());
    // 同步主题切换按钮高亮
    var cur = (state.cfg && state.cfg.theme) || 'auto';
    ['light', 'dark', 'auto'].forEach(function (t) {
      var b = $('theme-' + t);
      if (b) b.classList.toggle('active', t === cur);
    });
    if (rebuild) {
      // 主题变化：销毁重建图表（ECharts 主题只能 init 时指定）
      CH.disposeAll();
      renderCachedCharts();
    }
  }

  if (mediaDark && mediaDark.addEventListener) {
    mediaDark.addEventListener('change', function () {
      if ((state.cfg && state.cfg.theme || 'auto') === 'auto') applyTheme(true);
    });
  }

  function setTheme(t) {
    state.cfg.theme = t;
    applyTheme(true);
  }

  // ---------- 视图切换 ----------
  function switchView(name) {
    if (name === 'panel') { hide($('view-onboarding')); show($('view-panel')); }
    else { hide($('view-panel')); show($('view-onboarding')); }
  }

  /** 401：整页退回引导视图并红字提示 */
  function backToOnboarding(msg) {
    switchView('onboarding');
    var err = $('onboard-error');
    err.textContent = msg;
    show(err);
  }

  // ---------- KPI 渲染 ----------
  /** 环比徽章：升红降绿（A 股风格），无基准时留空 */
  function setDelta(id, change, label) {
    var el = $(id);
    if (!change) { el.textContent = ''; el.className = 'kpi-delta'; return; }
    var arrow = change.dir > 0 ? '▲' : (change.dir < 0 ? '▼' : '—');
    el.textContent = arrow + ' ' + change.text + ' ' + label;
    el.className = 'kpi-delta ' + (change.dir > 0 ? 'delta-up' : (change.dir < 0 ? 'delta-down' : 'delta-flat'));
  }

  function renderKpis(kpi) {
    $('kpi-requests').textContent = F.fullNumber(kpi.requestCount);
    $('kpi-total-tokens').textContent = F.abbrev(kpi.totalTokens, state.cfg.numberStyle);
    $('kpi-uncached-tokens').textContent = F.abbrev(kpi.uncachedTokens, state.cfg.numberStyle);
    $('kpi-cached-tokens').textContent = F.abbrev(kpi.cachedTokens, state.cfg.numberStyle);
    $('kpi-rsp-tokens').textContent = F.abbrev(kpi.rspTokens, state.cfg.numberStyle);
    $('kpi-cache-rate').textContent = kpi.cacheRateText;
    $('kpi-ttft').textContent = F.latency(kpi.ttftMs);
    // 悬停显示完整值
    $('kpi-total-tokens').title = F.fullNumber(kpi.totalTokens);
    $('kpi-uncached-tokens').title = F.fullNumber(kpi.uncachedTokens);
    $('kpi-cached-tokens').title = F.fullNumber(kpi.cachedTokens);
    $('kpi-rsp-tokens').title = F.fullNumber(kpi.rspTokens);
    // 环比徽章（基准 = 上一等长周期）
    var cmp = kpi.compare, label = kpi.compareLabel;
    setDelta('kpi-requests-delta', cmp && F.pctChange(kpi.requestCount, cmp.request_count), label);
    setDelta('kpi-total-delta', cmp && F.pctChange(kpi.totalTokens, (cmp.req_tokens || 0) + (cmp.rsp_tokens || 0)), label);
    setDelta('kpi-uncached-delta', cmp && F.pctChange(kpi.uncachedTokens, Math.max(cmp.req_tokens - cmp.cached_tokens, 0)), label);
    setDelta('kpi-cached-delta', cmp && F.pctChange(kpi.cachedTokens, cmp.cached_tokens), label);
    setDelta('kpi-rsp-delta', cmp && F.pctChange(kpi.rspTokens, cmp.rsp_tokens), label);
    setDelta('kpi-cache-rate-delta',
      cmp && cmp.req_tokens > 0 && kpi.cacheHitRate !== null
        ? F.ppChange(kpi.cacheHitRate, cmp.cached_tokens / cmp.req_tokens) : null, label);
  }

  /** 某天 (YYYY-MM-DD) 生效的系数：版本历史最后一条 from <= 当天；无历史回退当前系数 */
  function creditOn(modelId, dateStr) {
    var hist = state.creditHistMap[modelId];
    if (hist && hist.length && dateStr) {
      var v = null;  // 日期早于首条历史（如 08-01 前）= 无生效系数，当天不计
      for (var i = 0; i < hist.length; i++) {
        if (hist[i].from <= dateStr) v = hist[i].credit; else break;
      }
      return v;
    }
    var cur = state.creditMap[modelId];
    return (cur === null || cur === undefined) ? null : cur;
  }

  /**
   * 单行 by-model 的 Credit 用量（三级回退）：
   * 1) 行级 credit（新后端：服务端按日生效折后价算好的窗口用量）→ 直读；
   * 2) 行无 credit 但有 daily 明细 + 目录系数 → Σ 当日总Tokens × 当日生效系数 ÷ 百万（旧后端兼容）；
   * 3) 无 daily（旧后端）→ 窗口总量 × 当前系数 ÷ 百万；无系数返回 null（展示 --）
   */
  function modelCreditUsage(r) {
    if (typeof r.credit === 'number') return r.credit;
    var i, c, sum = 0, has = false;
    if (r.daily && r.daily.length) {
      for (i = 0; i < r.daily.length; i++) {
        c = creditOn(r.model, r.daily[i].date);
        if (c !== null) { has = true; sum += (r.daily[i].total_tokens || 0) * c / 1e6; }
      }
      return has ? sum : null;
    }
    c = creditOn(r.model, null);
    return c !== null ? (r.total_tokens || 0) * c / 1e6 : null;
  }

  /** 列表内 ∑ 各模型逐日分段 Credit 估算用量；无任何有效系数返回 null（展示 --） */
  function sumCredit(list) {
    var sum = 0, has = false;
    (list || []).forEach(function (r) {
      var v = modelCreditUsage(r);
      if (v !== null) { has = true; sum += v; }
    });
    return has ? sum : null;
  }

  /**
   * 本月 by-model 逐日 Credit 聚合：date -> Credit 合计（趋势图 Credit 折线数据源）。
   * 1) 新后端：daily[].credit 为服务端按当日生效价目/折扣算好的值，直接累加；
   * 2) daily[].credit === null：服务端明确该日无价目/折扣，断线且不回退旧系数；
   * 3) 行有窗口 credit 但逐日字段缺失（旧缓存）：按当日 tokens 占比分摊，保证每日合计 = 窗口 credit；
   * 4) 旧后端（行无 credit）：当日总 Tokens × 当日生效系数 ÷ 百万（与 modelCreditUsage 回退一致）。
   */
  function buildDailyCreditMap(list) {
    var byDate = {};
    (list || []).forEach(function (r) {
      var days = r.daily || [];
      if (!days.length) return;
      var dayTotal = 0;
      days.forEach(function (d) { dayTotal += (d.total_tokens || 0); });
      var hasServerDaily = days.some(function (d) { return typeof d.credit === 'number'; });
      days.forEach(function (d) {
        var v = null;
        if (typeof d.credit === 'number') {
          v = d.credit;
        } else if (d.credit === null) {
          v = null;
        } else if (typeof r.credit === 'number' && !hasServerDaily) {
          v = dayTotal > 0 ? r.credit * (d.total_tokens || 0) / dayTotal : null;
        } else if (!hasServerDaily) {
          var c = creditOn(r.model, d.date);
          v = c !== null ? (d.total_tokens || 0) * c / 1e6 : null;
        }
        if (v !== null) byDate[d.date] = (byDate[d.date] || 0) + v;
      });
    });
    return byDate;
  }

  /** 归一化限额配置：空/非法/负数 -> null（未配置） */
  function toNum(v) {
    if (v === undefined || v === null || v === '') return null;
    var n = Number(v);
    return (!isFinite(n) || n < 0) ? null : n;
  }

  /** 限额紧凑显示：整数不带小数点，其余最多 2 位小数（如 500 -> "500"、0.5 -> "0.5"） */
  function compactCredit(v) {
    var n = Number(v);
    if (!isFinite(n)) return '';
    return n.toFixed(2).replace(/\.?0+$/, '');
  }

  var LIMIT_LABELS = { today: '每日限额', week: '每周限额', month: '每月限额' };
  var LIMIT_KEYS = { today: 'dailyCreditLimit', week: 'weeklyCreditLimit', month: 'monthlyCreditLimit' };

  /** 当前分页对应的 Credit 限额（未配置返回 null） */
  function periodLimit() {
    return toNum((state.cfg || {})[LIMIT_KEYS[state.period]]);
  }

  /** Credit 估算用量卡：Σ 各模型逐日分段用量；目录未提供系数时降级 -- */
  function renderCreditKpi(list) {
    var sum = sumCredit(list);
    var el = $('kpi-credit');
    var valText = sum === null ? '--' : F.credit(sum);
    var limit = periodLimit();
    if (sum !== null && limit !== null) {
      el.innerHTML = valText + '<span class="kpi-credit-limit">/' + compactCredit(limit) + '</span>';
    } else {
      el.textContent = valText;
    }
    var bdTip = '';
    if (sum !== null) {
      var bd = { input: 0, cached: 0, output: 0 };
      var hasBd = false;
      list.forEach(function (r) {
        if (r.credit_breakdown) {
          hasBd = true;
          bd.input += r.credit_breakdown.input;
          bd.cached += r.credit_breakdown.cached;
          bd.output += r.credit_breakdown.output;
        }
      });
      if (hasBd) {
        bdTip = '\n输入未命中 ' + bd.input.toFixed(4) + ' · 缓存命中 ' + bd.cached.toFixed(4) +
                ' · 输出 ' + bd.output.toFixed(4);
      }
    }
    el.title = sum === null ? '后端未提供计量数据（价目缺失且目录无系数）'
      : '服务端按日生效价目与折扣计量：Σ 逐日（未命中×输入价 + 命中×缓存价 + 输出×输出价），单价单位 Credit/百万 Tokens' + bdTip;
    renderCreditRemain(sum);
  }

  /** Credit 卡剩余额度子行：按分页匹配 每日/每周/每月限额，未超过绿、超过红 */
  function renderCreditRemain(used) {
    var box = $('kpi-credit-remain');
    if (!box) return;
    var limit = periodLimit();
    var label = LIMIT_LABELS[state.period] || '限额';
    box.className = 'kpi-remain';
    if (limit === null || used === null) { box.textContent = ''; return; }
    var diff = limit - used;
    if (diff >= 0) {
      box.textContent = '离' + label + '还差 ' + F.credit(diff);
      box.className = 'kpi-remain kpi-remain-ok';
    } else {
      box.textContent = '已超出' + label + ' ' + F.credit(-diff);
      box.className = 'kpi-remain kpi-remain-over';
    }
  }

  /** 本月用量（进度条用）：空列表视为 0；有记录但系数缺失返回 null */
  function monthCreditOrZero(list) {
    list = list || [];
    if (!list.length) return 0;
    return sumCredit(list);
  }

  /**
   * 本月 Credit 消耗速度（pacing，独立于分页）：
   * 轨道满格 = 月限额；实心 = 已用占月限额比例；竖线 = 匀速基准（月限额 ÷ 当月天数 × 本月第几天）；
   * 主句给出「按当前日均速度的月底预估」，高出基准的部分单独着橙色，超出月限额时橙色闪烁。
   */
  function renderQuotaBar(monthList) {
    var monthly = toNum((state.cfg || {}).monthlyCreditLimit);
    var used = monthCreditOrZero(monthList);
    var meta = $('quota-meta'), note = $('quota-note'), fill = $('quota-fill');
    var hint = $('quota-hint'), marker = $('quota-marker');
    var scale = $('quota-scale'), scaleMax = $('quota-scale-max');
    if (!meta || !fill) return;

    /** 无月限额 / 无系数：隐藏进度条基准与刻度，只留说明文案 */
    function degrade(text, showHint) {
      if (hint) { if (showHint) show(hint); else hide(hint); }
      meta.textContent = text;
      meta.className = 'quota-meta';
      note.textContent = '';
      note.className = 'quota-note';
      fill.style.width = '0';
      fill.className = 'quota-fill';
      if (marker) hide(marker);
      if (scale) hide(scale);
    }

    if (monthly === null) {
      degrade('尚未配置每月 Credit 限额', true);
      return;
    }
    if (hint) hide(hint);

    if (monthly === 0) {
      degrade('月限额配置为 0，本月任何 Credit 消耗都会超出', false);
      return;
    }

    if (used === null) {
      // 文案取 HEAD(新计量体系口径), 形式取 pr-3 的 degrade() 收敛
      degrade('本月有调用记录，但后端未提供计量数据（价目缺失且目录无系数），无法统计本月用量', false);
      return;
    }

    var now = new Date();
    var day = now.getDate();
    var dim = new Date(now.getFullYear(), now.getMonth() + 1, 0).getDate();
    var expected = monthly * day / dim;             // 匀速基准：到今天应该花到哪
    var usedPct = used / monthly * 100;
    var projected = used / day * dim;               // 按当前日均速度估算的月底用量
    var ratio = projected / monthly * 100;
    var ahead = used > expected;       // 等价于「按当前日均速度月底会超月限额」
    var overLimit = used > monthly;    // 本月已实际超出月限额

    if (scale) show(scale);
    if (scaleMax) scaleMax.textContent = '月限额 ' + F.credit(monthly);
    if (marker) {
      show(marker);
      // 100% 会被轨道圆角裁掉，月末收进一点保证竖线可见
      marker.style.left = Math.min(day / dim * 100, 99.5) + '%';
      marker.title = '匀速基准：第 ' + day + '/' + dim + ' 天应花到 ' + F.credit(expected) + ' Credit';
    }

    fill.style.width = Math.min(Math.max(usedPct, 0), 100) + '%';
    // 高出匀速基准的一段单独着色，分界正好落在基准竖线上
    fill.style.setProperty('--split', (ahead && used > 0 ? expected / used * 100 : 100) + '%');
    fill.className = 'quota-fill' + (overLimit ? ' over' : (ahead ? ' ahead' : ''));

    meta.className = 'quota-meta' + (ahead ? ' quota-meta-over' : '');
    if (used === 0) {
      meta.textContent = '本月暂无 Credit 消耗';
    } else if (ahead) {
      meta.textContent = '按当前日均速度，月底预计用 ' + F.credit(projected) + ' Credit，将超月限额 ' +
        F.credit(projected - monthly) + '（' + ratio.toFixed(1) + '%）';
    } else {
      meta.textContent = '按当前日均速度，月底预计用 ' + F.credit(projected) +
        ' Credit，占月限额 ' + ratio.toFixed(1) + '%';
    }

    var cmp = '与匀速基准持平';
    if (ahead) cmp = '比匀速基准多 ' + F.credit(used - expected);
    else if (used < expected) cmp = '比匀速基准少 ' + F.credit(expected - used);
    note.innerHTML = '已用 ' + F.credit(used) + ' Credit（月限额的 ' + usedPct.toFixed(1) + '%）· ' +
      '<span class="quota-pace-chip"></span>匀速基准 ' + F.credit(expected) +
      ' Credit（第 ' + day + '/' + dim + ' 天）· ' + cmp;
    note.className = 'quota-note ' + (overLimit || ahead ? 'quota-note-over' : 'quota-note-ok');
  }

  /** 将三类限额写回 state.cfg 并持久化到 localStorage（不覆盖 gatewayBaseUrl/apiKey），随后重渲染 */
  function applyLimits(daily, weekly, monthly) {
    var cfg = Object.assign({}, state.cfg, {
      dailyCreditLimit: toNum(daily),
      weeklyCreditLimit: toNum(weekly),
      monthlyCreditLimit: toNum(monthly)
    });
    state.cfg = cfg;
    var stored = C.readLocal() || {};
    C.saveLocal(Object.assign({}, stored, {
      dailyCreditLimit: cfg.dailyCreditLimit,
      weeklyCreditLimit: cfg.weeklyCreditLimit,
      monthlyCreditLimit: cfg.monthlyCreditLimit
    }));
    if (state.cache.model) renderCreditKpi(state.cache.model);
    if (state.cache.byModelMonth) renderQuotaBar(state.cache.byModelMonth);
  }

  /** 进度条卡片的「配置限额」小菜单：展开三段输入并写入配置 */
  function initQuotaCard() {
    var btn = $('btn-quota-config'), form = $('quota-form'), msg = $('q-msg');
    function closeForm() {
      hide(form);
      btn.textContent = '配置限额';
      if (msg) hide(msg);
    }
    btn.addEventListener('click', function () {
      if (form.classList.contains('hidden')) {
        var cfg = state.cfg || {};
        $('q-daily-limit').value = cfg.dailyCreditLimit == null ? '' : cfg.dailyCreditLimit;
        $('q-weekly-limit').value = cfg.weeklyCreditLimit == null ? '' : cfg.weeklyCreditLimit;
        $('q-monthly-limit').value = cfg.monthlyCreditLimit == null ? '' : cfg.monthlyCreditLimit;
        if (msg) hide(msg);
        show(form);
        btn.textContent = '收起';
      } else {
        closeForm();
      }
    });
    $('q-cancel').addEventListener('click', closeForm);
    $('q-save').addEventListener('click', function () {
      var daily = numField($('q-daily-limit'));
      var weekly = numField($('q-weekly-limit'));
      var monthly = numField($('q-monthly-limit'));
      var v = C.validate(Object.assign({}, state.cfg, {
        dailyCreditLimit: daily, weeklyCreditLimit: weekly, monthlyCreditLimit: monthly
      }));
      if (!v.ok) {
        if (msg) { msg.textContent = v.errors[0]; show(msg); }
        return;
      }
      applyLimits(daily, weekly, monthly);
      closeForm();
    });
  }

  var KPI_IDS = ['kpi-requests', 'kpi-total-tokens', 'kpi-uncached-tokens', 'kpi-cached-tokens', 'kpi-rsp-tokens', 'kpi-credit', 'kpi-cache-rate', 'kpi-ttft'];
  var KPI_DELTA_IDS = ['kpi-requests-delta', 'kpi-total-delta', 'kpi-uncached-delta', 'kpi-cached-delta', 'kpi-rsp-delta', 'kpi-cache-rate-delta'];

  function setKpiState(st, msg) {
    KPI_IDS.forEach(function (id) {
      var el = $(id);
      if (st === 'loading') { el.textContent = '…'; el.classList.add('kpi-loading'); }
      else if (st === 'error') { el.textContent = '--'; el.classList.remove('kpi-loading'); }
      else el.classList.remove('kpi-loading');
    });
    if (st !== 'ready') {
      KPI_DELTA_IDS.forEach(function (id) { $(id).textContent = ''; $(id).className = 'kpi-delta'; });
      var remain = $('kpi-credit-remain');
      if (remain) { remain.textContent = ''; remain.className = 'kpi-remain'; }
    }
  }

  // ---------- 数据编排 ----------
  /** 统一取数：summary(window) 供 KPI+环比；by-*(window)；performance；daily 供趋势；今日加 hourly 分时；非本月额外取 byModel(month) 供月进度条 */
  function fetchAll(cfg) {
    var p = periodParams(state.period);
    var trendDays = p.days || cfg.trendDays || 14;
    var jobs = {
      summary: API.summary(cfg, p.window),
      byModel: API.byModel(cfg, p.window),
      byProvider: API.byProvider(cfg, p.window),
      perf: API.performance(cfg, p.hours, 'model'),
      daily: API.daily(cfg, trendDays),
      // 与 daily 同日期范围的逐日 Credit（含跨月日期）；旧后端无此端点时静默回退
      dailyCredit: API.dailyCredit(cfg, trendDays)
    };
    if (state.period === 'today') {
      jobs.hourly = API.hourly(cfg);
      jobs.hourlyCredit = API.hourlyCredit(cfg);
    }
    if (state.period !== 'month') jobs.byModelMonth = API.byModel(cfg, 'month');
    var names = Object.keys(jobs);
    return allSettled(names.map(function (n) { return jobs[n]; })).then(function (r) {
      var out = {};
      names.forEach(function (n, i) { out[n] = r[i]; });
      return out;
    });
  }

  /** performance 数据中取第一个模型的 ttft_avg_ms 作为整体均值（接口已按窗口聚合） */
  function extractTtft(perfData) {
    if (!perfData || !perfData.data || !perfData.data.length) return null;
    // 样本数加权平均
    var sumW = 0, sum = 0;
    perfData.data.forEach(function (d) {
      var w = d.samples_min || 1;
      sum += (d.ttft_avg_ms || 0) * w;
      sumW += w;
    });
    return sumW ? sum / sumW : null;
  }

  function loadAll() {
    if (state.inFlight) return Promise.resolve();
    state.inFlight = true;
    var period = state.period; // 本次请求绑定的周期：在途期间用户切周期则结果整批过期（见 then 开头）
    var isToday = period === 'today';
    // 布局先行：先切 grid 布局（趋势通铺/分时占位），再渲染内容，避免预载异常时布局错乱
    var chartsGrid = document.querySelector('.charts-grid');
    if (isToday) {
      chartsGrid.classList.remove('no-hourly');
      show($('card-hourly'));
    } else {
      chartsGrid.classList.add('no-hourly');
      hide($('card-hourly'));
    }
    // 网格重排后画布跟随主要靠 ResizeObserver；rAF 再兜底一次，覆盖不支持 RO 的老浏览器
    requestAnimationFrame(function () { CH.resizeAll(); });
    // 离线优先：先渲染当前周期缓存快照（无骨架屏等待，秒开），后台请求成功后覆盖
    var preloaded = false;
    try { preloaded = renderCurrentPeriodFromCache(); } catch (e) { /* 缓存数据异常时降级骨架屏 */ }
    setKpiState(preloaded ? 'ready' : 'loading');
    setCardState($('card-trend'), preloaded ? 'ready' : 'loading');
    setCardState($('card-model'), preloaded ? 'ready' : 'loading');
    setCardState($('card-provider'), preloaded ? 'ready' : 'loading');
    setCardState($('card-table'), preloaded ? 'ready' : 'loading');
    if (isToday) {
      if (!preloaded || CACHE.readUsage(state.cfg.gatewayBaseUrl, 'today', 'hourly')) {
        setCardState($('card-hourly'), 'ready');
      } else {
        setCardState($('card-hourly'), 'loading');
      }
    }

    return fetchAll(state.cfg).then(function (res) {
      state.inFlight = false;

      // 请求在途期间用户切换了周期：旧周期结果整批丢弃（不渲染、不落缓存），
      // 按新周期补跑——防止旧数据渲染进新视图、写错缓存键（离线回退时串数据）
      if (state.period !== period) { loadAll(); return; }

      // 任一接口 401 → 整页退回引导
      var results = [res.summary, res.daily, res.dailyCredit, res.byModel, res.byProvider, res.perf, res.hourly, res.hourlyCredit, res.byModelMonth].filter(Boolean);
      var unauthorized = results.some(function (r) {
        return r.status === 'rejected' && r.reason && r.reason.code === 'unauthorized';
      });
      if (unauthorized) {
        backToOnboarding('API Key 无效或已过期，请重新输入');
        return;
      }

      var anyFail = false;
      var restrictedFail = false; // 是否因 403 受限（封禁）失败 → 回退缓存展示

      // --- KPI（全周期统一走 summary，自带环比 compare） ---
      if (res.summary.status === 'fulfilled') {
        var v = res.summary.value;
        var d = v.data;
        // consumer 回显落缓存（403 时徽标可能拿不到，这里是最可靠的来源）
        if (v.consumer) {
          state.consumer = v.consumer;
          CACHE.saveConsumer(state.cfg.gatewayBaseUrl, v.consumer);
        }
        CACHE.saveUsage(state.cfg.gatewayBaseUrl, state.period, 'summary', v);
        renderKpis({
          requestCount: d.request_count,
          totalTokens: (d.req_tokens || 0) + (d.rsp_tokens || 0),
          uncachedTokens: Math.max((d.req_tokens || 0) - (d.cached_tokens || 0), 0),
          cachedTokens: d.cached_tokens || 0,
          rspTokens: d.rsp_tokens,
          cacheHitRate: d.cache_hit_rate,
          cacheRateText: F.hitRate(d.cache_hit_rate),
          ttftMs: res.perf.status === 'fulfilled' ? extractTtft(res.perf.value) : null,
          compare: v.compare || null,
          compareLabel: COMPARE_LABELS[(v.compare || {}).window] || '环比'
        });
        setKpiState('ready');
        $('last-updated').textContent = '更新于 ' + F.timeOfDay(v.as_of);
      } else {
        anyFail = true;
        restrictedFail = restrictedFail || (res.summary.reason && res.summary.reason.code === 'restricted');
        // 403/网络失败 → 回退缓存渲染 KPI（若有快照）
        if (!renderSummaryFromCache()) {
          setKpiState('error', res.summary.reason && res.summary.reason.message);
        }
      }

      // --- 每日 Credit（与趋势横轴同日期范围；旧后端 404 静默回退本月 by-model） ---
      if (res.dailyCredit && res.dailyCredit.status === 'fulfilled') {
        state.cache.creditTrend = res.dailyCredit.value.data || [];
        state.cache.creditTrendPeriod = state.period;
        CACHE.saveUsage(state.cfg.gatewayBaseUrl, state.period, 'dailyCredit', res.dailyCredit.value);
      } else {
        state.cache.creditTrend = null;
        state.cache.creditTrendPeriod = null;
        // 网络失败/旧后端 404：回退当前周期的 dailyCredit 快照；没有快照则用本月 by-model 兜底
        var creditSnap = CACHE.readUsage(state.cfg.gatewayBaseUrl, state.period, 'dailyCredit');
        if (creditSnap) {
          state.cache.creditTrend = creditSnap.data.data || [];
          state.cache.creditTrendPeriod = state.period;
        }
      }

      // --- 每日趋势 ---
      handleTrend(res.daily);

      // --- 今日分时（含逐时 Credit；旧后端 404 时仅少一条线，不影响分时图） ---
      if (isToday) {
        if (res.hourlyCredit && res.hourlyCredit.status === 'fulfilled') {
          state.cache.hourlyCredit = res.hourlyCredit.value.data || [];
          CACHE.saveUsage(state.cfg.gatewayBaseUrl, 'today', 'hourlyCredit', res.hourlyCredit.value);
        } else {
          state.cache.hourlyCredit = null;
          var hourlyCreditSnap = CACHE.readUsage(state.cfg.gatewayBaseUrl, 'today', 'hourlyCredit');
          if (hourlyCreditSnap) state.cache.hourlyCredit = hourlyCreditSnap.data.data || [];
        }
        handleHourly(res.hourly);
      }

      // --- 模型分布 / 明细表（共用 by-model） ---
      if (res.byModel.status === 'fulfilled') {
        var list = res.byModel.value.data || [];
        CACHE.saveUsage(state.cfg.gatewayBaseUrl, state.period, 'byModel', res.byModel.value);
        state.cache.model = list;
        state.tableRows = list;
        renderModelChart(list);
        renderTable(list);
        renderCreditKpi(list);
      } else {
        anyFail = true;
        restrictedFail = restrictedFail || (res.byModel.reason && res.byModel.reason.code === 'restricted');
        var byModelSnap = CACHE.readUsage(state.cfg.gatewayBaseUrl, state.period, 'byModel');
        if (byModelSnap) {
          state.cache.model = byModelSnap.data.data || [];
          state.tableRows = state.cache.model;
          renderModelChart(state.cache.model);
          renderTable(state.cache.model);
          renderCreditKpi(state.cache.model);
        } else {
          setCardState($('card-model'), 'error', res.byModel.reason && res.byModel.reason.message);
          setCardState($('card-table'), 'error', res.byModel.reason && res.byModel.reason.message);
        }
      }

      // --- 供应商分布 ---
      if (res.byProvider.status === 'fulfilled') {
        var plist = res.byProvider.value.data || [];
        CACHE.saveUsage(state.cfg.gatewayBaseUrl, state.period, 'byProvider', res.byProvider.value);
        state.cache.provider = plist;
        renderProviderChart(plist);
      } else {
        anyFail = true;
        restrictedFail = restrictedFail || (res.byProvider.reason && res.byProvider.reason.code === 'restricted');
        var byProviderSnap = CACHE.readUsage(state.cfg.gatewayBaseUrl, state.period, 'byProvider');
        if (byProviderSnap) {
          state.cache.provider = byProviderSnap.data.data || [];
          renderProviderChart(state.cache.provider);
        } else {
          setCardState($('card-provider'), 'error', res.byProvider.reason && res.byProvider.reason.message);
        }
      }

      // --- 本月 Credit 消耗速度（pacing，独立于分页） ---
      if (state.period === 'month') {
        state.cache.byModelMonth = res.byModel.status === 'fulfilled' ? (res.byModel.value.data || []) : null;
      } else if (res.byModelMonth && res.byModelMonth.status === 'fulfilled') {
        state.cache.byModelMonth = res.byModelMonth.value.data || [];
        CACHE.saveUsage(state.cfg.gatewayBaseUrl, 'month', 'byModelMonth', res.byModelMonth.value);
      } else {
        state.cache.byModelMonth = null;
      }
      // 非本月分页且本月拉取失败 → 回退缓存月度快照
      if (state.period !== 'month' && !state.cache.byModelMonth) {
        var monthSnap = CACHE.readUsage(state.cfg.gatewayBaseUrl, 'month', 'byModelMonth');
        if (monthSnap) state.cache.byModelMonth = monthSnap.data.data || [];
      }
      if (state.period === 'month' && !state.cache.byModelMonth) {
        var monthSnap2 = CACHE.readUsage(state.cfg.gatewayBaseUrl, 'month', 'byModel');
        if (monthSnap2) state.cache.byModelMonth = monthSnap2.data.data || [];
      }
      // 本月逐日 Credit 晚于趋势图数据到达：补渲染一次，让 Credit 折线接上
      rerenderTrendWithCredit();
      renderQuotaBar(state.cache.byModelMonth);

      // --- 失败 Header 提示 ---
      if (anyFail) {
        state.consecutiveFails++;
        if (restrictedFail) {
          var allFromCache = renderStatusFromCache();
          showHeaderNotice('API Key 被限制访问（403，可能因超量被临时封禁）' +
            (allFromCache ? '，当前展示最近一次成功获取的缓存数据' : ''), 'warn');
        } else {
          showHeaderNotice('部分数据加载失败，将在下次刷新时重试', 'warn');
        }
      } else {
        state.consecutiveFails = 0;
        hideHeaderNotice();
      }
    }).catch(function (err) {
      // 编排层异常兜底
      state.inFlight = false;
      // 在途期间切换过周期：本次失败同样过期，直接补跑新周期
      if (state.period !== period) { loadAll(); return; }
      state.consecutiveFails++;
      showHeaderNotice('刷新失败：' + ((err && err.message) || '未知错误'), 'warn');
    });
  }

  /** summary 快照回退渲染；成功返回 true（有快照且渲染了 KPI） */
  function renderSummaryFromCache() {
    var snap = CACHE.readUsage(state.cfg.gatewayBaseUrl, state.period, 'summary');
    if (!snap) return false;
    var v = snap.data, d = v.data;
    renderKpis({
      requestCount: d.request_count,
      totalTokens: (d.req_tokens || 0) + (d.rsp_tokens || 0),
      uncachedTokens: Math.max((d.req_tokens || 0) - (d.cached_tokens || 0), 0),
      cachedTokens: d.cached_tokens || 0,
      rspTokens: d.rsp_tokens,
      cacheHitRate: d.cache_hit_rate,
      cacheRateText: F.hitRate(d.cache_hit_rate),
      ttftMs: null,
      compare: v.compare || null,
      compareLabel: COMPARE_LABELS[(v.compare || {}).window] || '环比'
    });
    setKpiState('ready');
    $('last-updated').textContent = '更新于 ' + F.timeOfDay(v.as_of) + '（缓存 ' + F.dateTime(new Date(snap.at)) + '）';
    return true;
  }

  /**
   * 离线优先：用当前周期的缓存快照渲染全部数据区（KPI/趋势/分布/明细/月进度条）。
   * 返回是否有任一快照被渲染。后台请求完成后 loadAll 的 then 分支会覆盖为最新数据。
   */
  function renderCurrentPeriodFromCache() {
    var any = false;
    var trendFromCache = false;
    // KPI（summary 快照，含环比）
    if (renderSummaryFromCache()) any = true;
    // 每日 Credit（与 daily 同范围）快照；无快照时 renderTrendChart 回退本月 by-model
    var creditSnap = CACHE.readUsage(state.cfg.gatewayBaseUrl, state.period, 'dailyCredit');
    if (creditSnap) {
      state.cache.creditTrend = creditSnap.data.data || [];
      state.cache.creditTrendPeriod = state.period;
    } else {
      state.cache.creditTrend = null;
      state.cache.creditTrendPeriod = null;
    }
    // 趋势图（daily 快照）
    var trendSnap = CACHE.readUsage(state.cfg.gatewayBaseUrl, state.period, 'daily');
    if (trendSnap) {
      state.cache.trend = trendSnap.data.data || [];
      renderTrendChart(state.cache.trend);
      trendFromCache = true;
      any = true;
    }
    // 分时图（hourly 仅今日周期）
    if (state.period === 'today') {
      var hourlyCreditSnap = CACHE.readUsage(state.cfg.gatewayBaseUrl, 'today', 'hourlyCredit');
      state.cache.hourlyCredit = hourlyCreditSnap ? (hourlyCreditSnap.data.data || []) : null;
      var hourlySnap = CACHE.readUsage(state.cfg.gatewayBaseUrl, 'today', 'hourly');
      if (hourlySnap) {
        state.cache.hourly = hourlySnap.data.data || [];
        renderHourlyChart(state.cache.hourly);
        any = true;
      }
    }
    // 模型分布 + 明细表（byModel 快照）
    var byModelSnap = CACHE.readUsage(state.cfg.gatewayBaseUrl, state.period, 'byModel');
    if (byModelSnap) {
      state.cache.model = byModelSnap.data.data || [];
      state.tableRows = state.cache.model;
      renderModelChart(state.cache.model);
      renderTable(state.cache.model);
      renderCreditKpi(state.cache.model);
      any = true;
    }
    // 供应商分布
    var byProviderSnap = CACHE.readUsage(state.cfg.gatewayBaseUrl, state.period, 'byProvider');
    if (byProviderSnap) {
      state.cache.provider = byProviderSnap.data.data || [];
      renderProviderChart(state.cache.provider);
      any = true;
    }
    // 月进度条（byModelMonth 或月周期 byModel 快照）
    var monthSnap = CACHE.readUsage(state.cfg.gatewayBaseUrl, 'month', 'byModelMonth') ||
      CACHE.readUsage(state.cfg.gatewayBaseUrl, 'month', 'byModel');
    if (monthSnap) {
      state.cache.byModelMonth = monthSnap.data.data || [];
      renderQuotaBar(state.cache.byModelMonth);
      // 趋势图可能已先用 daily 快照渲染，本月逐日 Credit 到达后补一次折线
      if (trendFromCache) renderTrendChart(state.cache.trend);
      any = true;
    }
    return any;
  }

  /** 受限/失败时标注数据来源为缓存：所有卡片若为快照渲染，在 Header 时间处汇总标注 */
  function renderStatusFromCache() {
    var parts = [];
    if (CACHE.readUsage(state.cfg.gatewayBaseUrl, state.period, 'summary')) parts.push('KPI');
    if (CACHE.readUsage(state.cfg.gatewayBaseUrl, state.period, 'byModel')) parts.push('明细');
    if (CACHE.readUsage(state.cfg.gatewayBaseUrl, state.period, 'byProvider')) parts.push('分布');
    return parts.length > 0;
  }

  function handleTrend(dailyResult) {
    if (dailyResult.status === 'fulfilled') {
      var rows = dailyResult.value.data || [];
      CACHE.saveUsage(state.cfg.gatewayBaseUrl, state.period, 'daily', dailyResult.value);
      state.cache.trend = rows;
      renderTrendChart(rows);
    } else {
      var snap = CACHE.readUsage(state.cfg.gatewayBaseUrl, state.period, 'daily');
      if (snap) {
        state.cache.trend = snap.data.data || [];
        renderTrendChart(state.cache.trend);
      } else {
        // 无当前周期快照：清空趋势缓存，避免后续 Credit 补渲染把上一周期数据画回来
        state.cache.trend = null;
        setCardState($('card-trend'), 'error', dailyResult.reason && dailyResult.reason.message);
      }
    }
  }

  function handleHourly(hourlyResult) {
    if (hourlyResult && hourlyResult.status === 'fulfilled') {
      var rows = hourlyResult.value.data || [];
      CACHE.saveUsage(state.cfg.gatewayBaseUrl, 'today', 'hourly', hourlyResult.value);
      state.cache.hourly = rows;
      renderHourlyChart(rows);
    } else {
      var snap = CACHE.readUsage(state.cfg.gatewayBaseUrl, 'today', 'hourly');
      if (snap) {
        state.cache.hourly = snap.data.data || [];
        renderHourlyChart(state.cache.hourly);
      } else {
        setCardState($('card-hourly'), 'error', hourlyResult && hourlyResult.reason && hourlyResult.reason.message);
      }
    }
  }

  // ---------- 图表渲染 ----------
  function fmt() {
    return {
      abbrev: function (v) { return F.abbrev(v, state.cfg.numberStyle); },
      fullNumber: F.fullNumber, shortDate: F.shortDate, hourLabel: F.hourLabel,
      hitRate: F.hitRate, credit: F.credit
    };
  }

  function renderTrendChart(rows) {
    var card = $('card-trend');
    if (!rows.length) { setCardState(card, 'empty'); return; }
    setCardState(card, 'ready');
    state.cache.trendPeriod = state.period;
    // 优先用 daily-credit（与横轴同日期范围，含跨月日期）；旧后端/请求失败时回退本月 by-model
    var creditReady = state.cache.creditTrend !== null && state.cache.creditTrendPeriod === state.period;
    var creditByDate;
    if (creditReady) {
      creditByDate = {};
      state.cache.creditTrend.forEach(function (d) {
        if (d && typeof d.credit === 'number') creditByDate[d.date] = d.credit;
      });
    } else {
      creditByDate = buildDailyCreditMap(state.cache.byModelMonth);
    }
    CH.setOption('trend', $('chart-trend'), CH.trendOption(rows, fmt(), creditByDate));
  }

  /** 逐日 Credit / 目录系数晚到后补画趋势图；只补当前周期，避免把上一周期缓存画回来 */
  function rerenderTrendWithCredit() {
    if (state.cache.trend && state.cache.trendPeriod === state.period) {
      renderTrendChart(state.cache.trend);
    }
  }

  function renderHourlyChart(rows) {
    var card = $('card-hourly');
    if (!rows.length) { setCardState(card, 'empty'); return; }
    setCardState(card, 'ready');
    var creditByTs = null;
    if (state.cache.hourlyCredit) {
      creditByTs = {};
      state.cache.hourlyCredit.forEach(function (d) {
        if (d && typeof d.credit === 'number') {
          creditByTs[d.ts] = d.credit;
        }
      });
    }
    CH.setOption('hourly', $('chart-hourly'), CH.hourlyOption(rows, fmt(), creditByTs));
  }

  function renderModelChart(list) {
    var card = $('card-model');
    if (!list.length) { setCardState(card, 'empty'); return; }
    setCardState(card, 'ready');
    // 图例/坐标轴也统一用展示名（'其他（N 个模型）' 这类聚合项不含 id，映射后原样保留）；
    // 传入图表宽度供 y 轴标签区自适应，避免长名称被截断或挤压柱状区
    var el = $('chart-model');
    CH.setOption('model', el, CH.modelBarOption(withDisplayNames(list), fmt(), el ? el.clientWidth : 0));
  }

  function renderProviderChart(list) {
    var card = $('card-provider');
    if (!list.length) { setCardState(card, 'empty'); return; }
    setCardState(card, 'ready');
    CH.setOption('provider', $('chart-provider'), CH.providerDonutOption(list, fmt()));
  }

  /** 主题切换后用缓存数据重建图表 */
  function renderCachedCharts() {
    if (state.cache.trend) renderTrendChart(state.cache.trend);
    if (state.cache.hourly && state.period === 'today') renderHourlyChart(state.cache.hourly);
    if (state.cache.model) renderModelChart(state.cache.model);
    if (state.cache.provider) renderProviderChart(state.cache.provider);
  }

  // ---------- 可用模型目录（/v1/models） ----------
  /** 当前 state.modelCatalog 是否来自本次会话成功同步（而非 403 回退缓存） */
  function isFreshCatalog() {
    return state.catalogSyncedAt && (Date.now() - state.catalogSyncedAt.getTime()) < 5 * 60 * 1000;
  }

  /** 落库模型目录并构建 Credit 映射（models: [{id, name, credit, creditHistory}]） */
  function setModelCatalog(models) {
    state.modelCatalog = models;
    var cur = {}, hist = {};
    models.forEach(function (m) {
      if (m && m.id) { cur[m.id] = m.credit; hist[m.id] = m.creditHistory || []; }
    });
    state.creditMap = cur;
    state.creditHistMap = hist;
  }

  // ---------- 模型 id → 展示名（主体区与侧栏统一显示名称） ----------
  /** 模型标识归一化：去厂商前缀（`vendor/`）与分隔符后转小写，
   *  用于容忍 gateway 两侧命名不完全一致（大小写、`-`/`_`/`.`/空格、前缀方向不同） */
  function normModelKey(s) {
    if (!s) return '';
    s = String(s).toLowerCase();
    var slash = s.lastIndexOf('/');
    if (slash >= 0) s = s.slice(slash + 1);
    return s.replace(/[\s\-_.]+/g, '');
  }

  /**
   * 在目录里查 by-model / 图表用的模型 label，按「从严到宽」四步匹配：
   * 1) 忽略大小写的精确匹配；
   * 2) label 带厂商前缀（`vendor/目录id`，README 约定的形态）；
   * 3) 反过来：目录 id 带厂商前缀而 label 没有（gateway 两种写法都出现过）；
   * 4) 两边都去掉厂商前缀与 - _ . 空格后比较（兜底，容忍命名风格差异）。
   * 都查不到（目录外模型）返回 null。
   */
  function findCatalogModel(label) {
    var list = state.modelCatalog || [];
    if (!label) return null;
    var lower = String(label).toLowerCase();
    var i, m, id, idLower;
    for (i = 0; i < list.length; i++) {
      m = list[i];
      if (m && m.id && String(m.id).toLowerCase() === lower) return m;
    }
    for (i = 0; i < list.length; i++) {
      m = list[i];
      if (!m || !m.id) continue;
      idLower = String(m.id).toLowerCase();
      if (lower.length > idLower.length && lower.slice(-idLower.length) === idLower &&
          lower.charAt(lower.length - idLower.length - 1) === '/') {
        return m;  // label = 厂商/目录id
      }
      if (idLower.length > lower.length && idLower.slice(-lower.length) === lower &&
          idLower.charAt(idLower.length - lower.length - 1) === '/') {
        return m;  // 目录id = 厂商/label
      }
    }
    var key = normModelKey(label);
    if (!key) return null;
    for (i = 0; i < list.length; i++) {
      m = list[i];
      if (m && m.id && normModelKey(m.id) === key) return m;
    }
    return null;
  }

  /** 模型 label → 展示名：命中目录且该模型有 name 时用 name；
   *  目录外或未下发 name 时原样返回 label（退化为 id，与改造前一致） */
  function modelDisplayName(label) {
    if (!label) return label;
    var m = findCatalogModel(label);
    if (!m) return label;
    var name = catalogLabel(m);
    return name || label;
  }

  // 排查用：浏览器控制台执行 __BRU_DEBUG_MODELS() 可查看「目录 id / 用量里的 label / 匹配结果」，
  // 用于定位「左侧有名称、右侧仍显示 id」这类命名不一致问题（不影响正常渲染）
  window.__BRU_DEBUG_MODELS = function () {
    var list = state.cache.model || [];
    var catalogIds = (state.modelCatalog || []).map(function (m) { return m.id; });
    return {
      catalogSize: catalogIds.length,
      catalogIds: catalogIds,
      rows: list.map(function (r) {
        var hit = findCatalogModel(r.model);
        return {
          usageLabel: r.model,
          matchedCatalogId: hit ? hit.id : null,
          displayName: hit ? catalogLabel(hit) : null
        };
      })
    };
  };

  /** 批量取展示名：同一模型可能被不同厂商前缀拆成多行（volcengine/x 与 x），
   *  映射后会出现同名无法区分——这类冲突保留名称、补厂商前缀消歧（X（volcengine）），
   *  既满足「统一显示名称」又不至于出现两行一模一样 */
  function displayNamesFor(list) {
    var names = list.map(function (r) { return modelDisplayName(r.model); });
    // 目录非空却匹配不上的 label：大概率是两侧命名差异，打到控制台便于排查（不影响展示）
    if (state.modelCatalog && state.modelCatalog.length) {
      var unmatched = list.filter(function (r) { return !findCatalogModel(r.model); });
      if (unmatched.length) {
        console.warn('[BRU] 以下模型未能与 /v1/models 目录对应，暂显示原始 id：',
          unmatched.map(function (r) { return r.model; }),
          '目录 id 示例：', state.modelCatalog.slice(0, 5).map(function (m) { return m.id; }));
      }
    }
    var counts = {};
    names.forEach(function (n) { counts[n] = (counts[n] || 0) + 1; });
    return names.map(function (n, i) {
      if (counts[n] <= 1) return n;
      var label = String(list[i].model || '');
      var slash = label.indexOf('/');
      return slash > 0 ? n + '（' + label.slice(0, slash) + '）' : n;
    });
  }

  /** 图表用：把 list 里每条记录的 model 换成展示名（其余字段原样保留） */
  function withDisplayNames(list) {
    var names = displayNamesFor(list);
    return list.map(function (r, i) {
      var copy = Object.assign({}, r);
      copy.model = names[i];
      return copy;
    });
  }

  // ---------- 目录排序（模型 / Credit 系数，各自三态：不排序 → 正序 → 倒序） ----------
  // 两个维度互斥：同一时刻只有一个维度参与排序，另一个回到「不排序」；
  // 同维度内正/倒序也互斥，一个按钮循环三态。取值：none / model-asc / model-desc / credit-asc / credit-desc
  var CATALOG_SORT_STORE = 'blueregion-usage.catalog-sort.v1';
  var CATALOG_SORT_STATES = ['none', 'model-asc', 'model-desc', 'credit-asc', 'credit-desc'];
  // 旧版本（四按钮独立正/倒序）的存储值迁移，避免升级后丢失用户选择
  var CATALOG_SORT_LEGACY = { 'name-asc': 'model-asc', 'name-desc': 'model-desc' };
  var CATALOG_SORT_NAMES = { model: '模型', credit: 'Credit 系数' };

  /** 读取上次选择的排序状态；localStorage 不可用或值非法时回落「Credit 系数正序」（便宜在前） */
  function readCatalogSort() {
    try {
      var v = window.localStorage.getItem(CATALOG_SORT_STORE);
      if (CATALOG_SORT_LEGACY[v]) v = CATALOG_SORT_LEGACY[v];
      if (v && CATALOG_SORT_STATES.indexOf(v) >= 0) return v;
    } catch (e) { /* localStorage 不可用：用默认值 */ }
    return 'credit-asc';
  }

  /** 记住排序状态（失败静默：仅本次会话有效） */
  function saveCatalogSort(v) {
    try { window.localStorage.setItem(CATALOG_SORT_STORE, v); } catch (e) { /* ignore */ }
  }

  /** 解析排序状态为 { key, dir }（key: model/credit，dir: 1 正序 / -1 倒序；不排序时 key=null） */
  function parseCatalogSort(v) {
    if (v !== 'none' && CATALOG_SORT_STATES.indexOf(v) >= 0) {
      return { key: v.slice(0, v.indexOf('-')), dir: v.slice(-3) === 'asc' ? 1 : -1 };
    }
    return { key: null, dir: 0 };
  }

  /** 三态循环：切到另一维度 → 该维度正序；同维度 正序 → 倒序 → 不排序 → 正序 */
  function nextCatalogSort(key) {
    var cur = parseCatalogSort(state.catalogSort);
    if (cur.key !== key) return key + '-asc';
    if (cur.dir === 1) return key + '-desc';
    return 'none';
  }

  /** 模型展示名：优先 /v1/models 的 name，缺失（旧后端未下发）时回退 id */
  function catalogLabel(m) {
    if (!m) return '';
    var n = (typeof m.name === 'string') ? m.name.trim() : '';
    return n || m.id || '';
  }

  /** 某模型「当前生效系数」对应的生效起始日（credit_history 中最后一条 from <= 今天）；
   *  无历史/首条尚未生效时返回空串（渲染层不显示括号） */
  function currentCreditFrom(modelId) {
    var hist = state.creditHistMap[modelId];
    if (!hist || !hist.length) return '';
    var today = F.todayStr();
    var from = '';
    for (var i = 0; i < hist.length; i++) {
      if (hist[i].from <= today) from = hist[i].from; else break;  // 历史按 from 升序
    }
    return from;
  }

  /** 模型名比较：按展示名比较（与列表所见一致），大小写不敏感；
   *  同名不同大小写时按原串定序，保证结果稳定 */
  function compareCatalogName(a, b) {
    var na = catalogLabel(a), nb = catalogLabel(b);
    var ka = na.toLowerCase(), kb = nb.toLowerCase();
    return ka > kb ? 1 : ka < kb ? -1 : (na > nb ? 1 : -1);
  }

  /** 模型当前生效 Credit 系数（无则 null） */
  function catalogCredit(m) {
    return (m && typeof m.credit === 'number') ? m.credit : null;
  }

  /** 按排序状态比较两个模型：同值/无系数时以模型名正序兜底，
   *  系数缺失的模型恒排末尾（不随正/倒序翻转） */
  function compareCatalog(a, b, sortState) {
    var s = parseCatalogSort(sortState);
    if (!s.key) return 0;
    if (s.key === 'model') return compareCatalogName(a, b) * s.dir;
    var va = catalogCredit(a), vb = catalogCredit(b);
    if (va === null) return vb === null ? compareCatalogName(a, b) : 1;
    if (vb === null) return -1;
    return (va === vb) ? compareCatalogName(a, b) : (va - vb) * s.dir;
  }

  /** 同步两列表头（三态按钮）的箭头/高亮/title，以及网格悬停说明 */
  function syncCatalogSortUI() {
    var cur = parseCatalogSort(state.catalogSort);
    Array.prototype.forEach.call(document.querySelectorAll('#catalog-list .catalog-list-head .cat-col'), function (b) {
      var key = b.getAttribute('data-cat-sort');
      var dir = (cur.key === key) ? cur.dir : 0;
      var arrow = b.querySelector('.cat-sort-dir');
      if (arrow) arrow.textContent = dir === 1 ? '↑' : dir === -1 ? '↓' : '↕';
      b.classList.toggle('active', dir !== 0);
      b.setAttribute('aria-pressed', dir !== 0 ? 'true' : 'false');
      b.setAttribute('aria-label', CATALOG_SORT_NAMES[key] + '，当前' +
        (dir === 1 ? '正序' : dir === -1 ? '倒序' : '未排序') + '，点击切换排序');
      b.title = (dir === 1 ? '当前：正序，点击切为倒序' : dir === -1 ? '当前：倒序，点击切为不排序'
        : '当前：不排序，点击切为正序') + '（按' + CATALOG_SORT_NAMES[key] + '排序）';
    });
    // 不再给列表容器挂 title：鼠标悬停模型名时它会和详情浮层同时弹出（原生 tooltip 与自定义层叠在一起）
  }

  // ---------- 可用模型栏：展开 / 收起到侧边 ----------
  var CATALOG_RAIL_STORE = 'blueregion-usage.catalog-rail.v1';
  // 与 CSS 断点一致：<1200px 侧栏改为通铺在内容上方，默认收起
  var CATALOG_RAIL_NARROW = '(max-width: 1199px)';
  var railResizeTimer = null;
  var headerResizeObserver = null;

  /** 页头是 sticky 的：把页头高度写进 CSS 变量 --panel-header-h，
   *  侧栏 sticky 时停靠在页头下方（否则滚动后会被页头盖住） */
  function watchHeaderHeight() {
    var header = document.querySelector('.panel-header');
    if (!header) return;
    var apply = function () {
      document.documentElement.style.setProperty('--panel-header-h', header.offsetHeight + 'px');
    };
    apply();
    if (headerResizeObserver) headerResizeObserver.disconnect();
    if (window.ResizeObserver) {
      headerResizeObserver = new ResizeObserver(apply);
      headerResizeObserver.observe(header);
    } else {
      window.addEventListener('resize', apply);
    }
  }

  /** 读取侧栏展开状态；没存过时桌面默认展开、窄屏默认收起（窄屏侧栏会挤占主内容） */
  function readRailCollapsed() {
    try {
      var v = window.localStorage.getItem(CATALOG_RAIL_STORE);
      if (v === 'collapsed') return true;
      if (v === 'open') return false;
    } catch (e) { /* localStorage 不可用：用默认值 */ }
    return window.matchMedia ? window.matchMedia(CATALOG_RAIL_NARROW).matches : false;
  }

  /** 应用侧栏展开/收起；persist=true 时记住选择（按钮文案、aria 与图表重排一并处理） */
  function applyRailState(collapsed, persist) {
    var rail = $('card-catalog');
    if (!rail) return;
    rail.classList.toggle('collapsed', collapsed);
    // 内容居中补偿按侧栏实际占宽计算，收起时同步给 CSS 变量
    var shell = document.querySelector('.panel-shell');
    if (shell) shell.classList.toggle('rail-collapsed', collapsed);
    var btn = $('catalog-toggle');
    if (btn) {
      btn.textContent = collapsed ? '»' : '«';
      btn.title = collapsed ? '展开可用模型栏' : '收起到侧边';
      btn.setAttribute('aria-expanded', collapsed ? 'false' : 'true');
    }
    if (persist) {
      try {
        window.localStorage.setItem(CATALOG_RAIL_STORE, collapsed ? 'collapsed' : 'open');
      } catch (e) { /* ignore */ }
    }
    // 主内容宽度变了：ResizeObserver 通常已触发重排，这里在宽度动画结束后再兜底一次；
    // 展开后名称可用宽度恢复，需重算字号（收起时 onCatalogResize 内部会跳过）
    clearTimeout(railResizeTimer);
    railResizeTimer = setTimeout(function () {
      if (window.BRU && window.BRU.charts) window.BRU.charts.resizeAll();
      onCatalogResize();
    }, 220);
  }

  function initCatalogRail() {
    applyRailState(readRailCollapsed(), false);
    var btn = $('catalog-toggle');
    if (btn) {
      btn.addEventListener('click', function () {
        applyRailState(!$('card-catalog').classList.contains('collapsed'), true);
      });
    }
    // 侧栏展收/窗口缩放会改变名称可用宽度，重跑一次字号自适应
    window.addEventListener('resize', onCatalogResize);
  }

  // ---------- 模型详情（浮层内容构建） ----------

  /** 详情里的一行「标签 + 值」：值为空显示 —，mono 用于 id 这类等宽内容 */
  function mdlRow(label, value, opts) {
    var row = document.createElement('div');
    row.className = 'mdl-row';
    var dt = document.createElement('dt');
    dt.textContent = label;
    var dd = document.createElement('dd');
    var empty = (value === null || value === undefined || value === '');
    dd.textContent = empty ? '—' : String(value);
    var cls = [];
    if (empty) cls.push('mdl-muted');
    if (opts && opts.mono) cls.push('mono');
    if (cls.length) dd.className = cls.join(' ');
    row.appendChild(dt);
    row.appendChild(dd);
    return row;
  }

  function mdlSubTitle(text) {
    var el = document.createElement('div');
    el.className = 'mdl-sub';
    el.textContent = text;
    return el;
  }

  /** 秒级时间戳 -> 'YYYY-MM-DD HH:MM'（接口 created 字段），无效返回空串 */
  function epochToDateTime(sec) {
    if (typeof sec !== 'number' || !isFinite(sec) || sec <= 0) return '';
    return F.dateTime(new Date(sec * 1000));
  }

  // ---------- 模型详情浮层（悬停模型名即出；触屏/键盘用点击或聚焦同样可见） ----------
  // 悬停模型名即出详情浮层（点击/聚焦同样可见）；面板本身接收鼠标事件，
  // 鼠标从名称移进面板也不会立刻收起（标准 hover card 行为）
  var catTipEl = null;
  var catTipShowTimer = null;
  var catTipHideTimer = null;
  var catTipAnchor = null;         // 当前浮层锚定的模型名元素
  var CAT_TIP_DELAY = 140;         // 悬停出层延时：避免鼠标扫过列表时闪烁
  var CAT_TIP_HIDE_DELAY = 120;    // 移出后延时收起：留出移进面板的时间
  function ensureCatTip() {
    if (catTipEl) return catTipEl;
    catTipEl = document.createElement('div');
    catTipEl.className = 'cat-tip hidden';
    catTipEl.setAttribute('role', 'dialog');
    catTipEl.setAttribute('aria-label', '模型详情');
    // 鼠标进入面板保持显示；离开面板延时收起
    catTipEl.addEventListener('mouseenter', function () {
      clearTimeout(catTipHideTimer);
      clearTimeout(catTipShowTimer);
    });
    catTipEl.addEventListener('mouseleave', function () {
      clearTimeout(catTipHideTimer);
      catTipHideTimer = setTimeout(hideCatTip, CAT_TIP_HIDE_DELAY);
    });
    document.body.appendChild(catTipEl);
    return catTipEl;
  }

  /** 浮层定位：水平优先落在侧栏右缘之外（不压住列表里的系数列），放不下则翻到左侧；
   *  垂直与锚定行对齐，越界时上移，始终留在视口内 */
  function positionCatTip(anchorEl) {
    var tip = catTipEl;
    var a = anchorEl.getBoundingClientRect();
    var t = tip.getBoundingClientRect();
    var gap = 10, edge = 8;
    var rail = $('card-catalog');
    var railRight = rail ? rail.getBoundingClientRect().right : a.right;
    var left = Math.max(a.right + gap, railRight + gap);
    if (left + t.width > window.innerWidth - edge) {
      left = a.left - t.width - gap;   // 右侧不够：翻到名称左侧
    }
    if (left < edge) left = edge;
    var top = a.top;
    if (top + t.height > window.innerHeight - edge) {
      top = Math.max(edge, window.innerHeight - t.height - edge);
    }
    tip.style.left = Math.round(left) + 'px';
    tip.style.top = Math.round(top) + 'px';
  }

  /** 显示某模型的详情浮层（内容为 /v1/models 全量字段 + 系数历史） */
  function showCatTip(model, anchorEl) {
    clearTimeout(catTipHideTimer);
    clearTimeout(catTipShowTimer);
    var tip = ensureCatTip();
    catTipAnchor = anchorEl;
    tip.innerHTML = '';
    tip.appendChild(buildModelDetailPanel(model));
    tip.scrollTop = 0;
    tip.classList.remove('hidden');
    positionCatTip(anchorEl);   // 需先可见才能量到尺寸
    // 浮层高度受视口限制，重新定位一次（内容可能触发滚动条导致宽度变化）
    positionCatTip(anchorEl);
  }

  function hideCatTip() {
    clearTimeout(catTipShowTimer);
    clearTimeout(catTipHideTimer);
    catTipAnchor = null;
    if (catTipEl) catTipEl.classList.add('hidden');
  }

  /** 给模型名绑定悬停/聚焦交互（点击不做切换：悬停已出层，点击再切换会闪） */
  /** 整行一个悬浮事件：进入行内任意位置（名称或系数区）即出详情，移出延时收起；
   *  keyboardEl（模型名）额外承接聚焦/失焦，供键盘用户查看，不额外引入其他 hover 行为 */
  function bindCatTip(rowEl, model, keyboardEl) {
    rowEl.addEventListener('mouseenter', function () {
      clearTimeout(catTipShowTimer);
      clearTimeout(catTipHideTimer);
      catTipShowTimer = setTimeout(function () { showCatTip(model, rowEl); }, CAT_TIP_DELAY);
    });
    rowEl.addEventListener('mouseleave', function () {
      clearTimeout(catTipShowTimer);
      clearTimeout(catTipHideTimer);
      catTipHideTimer = setTimeout(hideCatTip, CAT_TIP_HIDE_DELAY);
    });
    if (keyboardEl) {
      keyboardEl.addEventListener('focus', function () { showCatTip(model, rowEl); });
      keyboardEl.addEventListener('blur', hideCatTip);
    }
  }

  function initCatTip() {
    // 列表内部滚动、页面滚动、缩放都会让浮层错位，直接收起
    window.addEventListener('scroll', hideCatTip, true);
    window.addEventListener('resize', hideCatTip);
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' || e.keyCode === 27) hideCatTip();
    });
  }

  /** 列头下方的本地搜索框：输入即过滤（本地，不发请求），Esc 或点 ✕ 清空 */
  function initCatSearch() {
    var input = $('cat-search');
    var clearBtn = $('cat-search-clear');
    if (!input) return;
    function apply() {
      state.catalogQuery = input.value.trim();
      if (clearBtn) clearBtn.classList.toggle('hidden', !state.catalogQuery);
      hideCatTip();  // 过滤后行位置会变，先收起浮层
      renderModelCatalog(state.modelCatalog);
    }
    input.addEventListener('input', apply);
    input.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' || e.keyCode === 27) {
        e.stopPropagation();  // 只清空搜索，不触发全局 Esc 逻辑
        input.value = '';
        apply();
        input.blur();
      }
    });
    if (clearBtn) {
      clearBtn.addEventListener('click', function () {
        input.value = '';
        apply();
        input.focus();
      });
    }
  }

  /** 系数版本历史表：生效起始日 / 系数 / 状态，当前生效区间高亮 */
  function buildCreditHistTable(hist) {
    var today = F.todayStr();
    var curIdx = -1;
    for (var i = 0; i < hist.length; i++) {
      if (hist[i].from <= today) curIdx = i; else break;  // 历史按 from 升序
    }
    var table = document.createElement('table');
    table.className = 'mdl-hist';
    var thead = document.createElement('thead');
    var hr = document.createElement('tr');
    ['生效起始日', 'Credit 系数', '状态'].forEach(function (t) {
      var th = document.createElement('th');
      th.textContent = t;
      hr.appendChild(th);
    });
    thead.appendChild(hr);
    table.appendChild(thead);

    var tbody = document.createElement('tbody');
    hist.forEach(function (h, i) {
      var tr = document.createElement('tr');
      if (i === curIdx) tr.className = 'is-current';
      var tdFrom = document.createElement('td');
      tdFrom.textContent = h.from;
      var tdCredit = document.createElement('td');
      tdCredit.textContent = Number(h.credit).toFixed(2);
      var tdState = document.createElement('td');
      if (i === curIdx) {
        tdState.textContent = '当前生效';
      } else if (curIdx >= 0 && i < curIdx) {
        tdState.textContent = '已失效';
        tdState.className = 'mdl-muted';
      } else if (curIdx < 0) {
        tdState.textContent = '未生效';
        tdState.className = 'mdl-muted';
      } else {
        tdState.textContent = '未生效';
        tdState.className = 'mdl-muted';
      }
      tr.appendChild(tdFrom);
      tr.appendChild(tdCredit);
      tr.appendChild(tdState);
      tbody.appendChild(tr);
    });
    table.appendChild(tbody);
    return table;
  }

  /** 详情正文：/v1/models 返回的字段全量呈现（缺失显示 —）+ 系数历史 + 其他透传字段 */
  function buildModelDetail(m) {
    var frag = document.createDocumentFragment();
    var fields = document.createElement('dl');
    fields.className = 'mdl-fields';

    fields.appendChild(mdlRow('模型 ID', m.id, { mono: true }));
    // 接口没下发 name 时列表回退显示 id，这里如实标 —，避免与上一行重复
    fields.appendChild(mdlRow('展示名', m.name || ''));
    fields.appendChild(mdlRow('归属方', m.ownedBy || ''));
    fields.appendChild(mdlRow('对象类型', m.object || ''));

    var createdText = '';
    if (m.created) {
      var dt = epochToDateTime(m.created);
      createdText = dt ? dt + '（' + m.created + '）' : String(m.created);
    }
    fields.appendChild(mdlRow('创建时间', createdText));

    var cur = catalogCredit(m);
    var from = currentCreditFrom(m.id);
    fields.appendChild(mdlRow('Credit 系数',
      cur === null ? '未提供（后端未下发该模型系数）'
        : cur.toFixed(2) + (from ? '（' + from + ' 起生效）' : '')));
    frag.appendChild(fields);

    var hist = state.creditHistMap[m.id] || [];
    if (hist.length) {
      frag.appendChild(mdlSubTitle('Credit 系数历史'));
      frag.appendChild(buildCreditHistTable(hist));
    }

    var extras = m.extras || null;
    var keys = extras ? Object.keys(extras) : [];
    if (keys.length) {
      frag.appendChild(mdlSubTitle('接口返回的其他字段'));
      var dl = document.createElement('dl');
      dl.className = 'mdl-fields';
      keys.forEach(function (k) {
        dl.appendChild(mdlRow(k, extras[k]));
      });
      frag.appendChild(dl);
    }
    return frag;
  }

  /** 悬停详情面板的整体渲染：标题 + 全量字段（与原先弹窗内容一致） */
  function buildModelDetailPanel(m) {
    var frag = document.createDocumentFragment();
    var title = document.createElement('div');
    title.className = 'cat-tip-title';
    title.textContent = catalogLabel(m) || '模型详情';
    frag.appendChild(title);
    frag.appendChild(buildModelDetail(m));
    return frag;
  }

  // ---------- 目录本地模糊搜索（不发请求，纯前端过滤） ----------
  /** 子序列匹配：needle 的字符按顺序出现即可（如 "dsv41" 命中 "deepseek-v4.1-flash"） */
  function isSubsequence(hay, needle) {
    var j = 0;
    for (var i = 0; i < hay.length && j < needle.length; i++) {
      if (hay.charAt(i) === needle.charAt(j)) j++;
    }
    return j === needle.length;
  }

  /** 单条模型是否命中查询：连续子串优先，其次模糊子序列；
   *  查询按空格分词，词间为 AND；大小写与 - _ . 空格分隔符不敏感（"deepseek flash" 也能命中 model-id） */
  function catSearchMatch(m, query) {
    var hay = ((catalogLabel(m) || '') + ' ' + (m.id || '') + ' ' + (m.ownedBy || '')).toLowerCase();
    var compact = hay.replace(/[\s\-_.]+/g, '');
    var parts = String(query).toLowerCase().split(/\s+/).filter(Boolean);
    return parts.every(function (p) {
      var pc = p.replace(/[\s\-_.]+/g, '');
      if (hay.indexOf(p) >= 0) return true;
      if (pc && compact.indexOf(pc) >= 0) return true;
      if (isSubsequence(hay, p)) return true;
      return !!(pc && isSubsequence(compact, pc));
    });
  }

  /** 左侧可用模型栏：两列纵向列表（模型展示名 / 当前生效 Credit 系数 +（生效起始日）），
   *  排序由 state.catalogSort 决定（模型 / Credit 系数，各自 不排序 / 正序 / 倒序 三态，互斥）；
   *  列头下方有本地模糊搜索（state.catalogQuery），只过滤已拿到的目录，不发请求；
   *  系数色阶呈现贵贱（青绿=便宜 → 橙红=贵）；整行悬浮看详情；使用缓存目录时标题标记最近同步时间 */
  function renderModelCatalog(models) {
    var note = $('catalog-sync-note');
    if (note) {
      if (state.catalogSyncedAt && !isFreshCatalog()) {
        note.textContent = '（缓存 · 同步于 ' + F.dateTime(state.catalogSyncedAt) + '）';
        note.title = '当前为最近一次成功同步的模型目录缓存（/v1/models 暂不可用）';
        show(note);
      } else {
        note.textContent = '';
        note.title = '';
        hide(note);
      }
    }
    var q = state.catalogQuery || '';
    var all = models.slice();
    // 搜索只过滤展示，不影响缓存与统计口径
    var items = q ? all.filter(function (m) { return catSearchMatch(m, q); }) : all;
    $('catalog-count').textContent = all.length
      ? (q ? '（' + items.length + ' / ' + all.length + ' 个）' : '（' + all.length + ' 个）')
      : '';
    var box = $('catalog-grid');
    box.innerHTML = '';
    syncCatalogSortUI();
    if (!all.length) {
      var empty = document.createElement('div');
      empty.className = 'catalog-empty';
      empty.textContent = '暂无可用模型';
      box.appendChild(empty);
      return;
    }
    if (!items.length) {
      var noMatch = document.createElement('div');
      noMatch.className = 'catalog-empty';
      noMatch.textContent = '没有匹配「' + q + '」的模型';
      box.appendChild(noMatch);
      return;
    }
    // 两列纵向列表：每行 = 模型展示名（左）+ 当前生效 Credit 系数及其生效日（右）
    if (state.catalogSort !== 'none') {
      items.sort(function (a, b) { return compareCatalog(a, b, state.catalogSort); });
    }
    var val = catalogCredit;
    var nums = items.map(val).filter(function (v) { return v !== null; });
    var lo = Math.min.apply(null, nums), hi = Math.max.apply(null, nums);
    var colorOf = function (v) {
      if (v === null) return '';
      var t = hi > lo ? (v - lo) / (hi - lo) : 0;
      return 'hsl(' + (155 - t * 125).toFixed(0) + ', 62%, 38%)';  // 155 青绿 -> 30 橙红
    };
    items.forEach(function (m) {
      var item = document.createElement('div');
      item.className = 'cat-item';
      var idEl = document.createElement('span');
      idEl.className = 'cat-id';
      idEl.textContent = catalogLabel(m);
      // 行内不挂任何原生 title：整行只有「悬浮出详情」这一个交互
      idEl.tabIndex = 0;
      var v = val(m);
      var cEl = document.createElement('span');
      cEl.className = 'cat-credit';
      cEl.style.color = colorOf(v);
      cEl.textContent = v === null ? '--' : v.toFixed(2);
      // 括号内为「该系数自哪一天起生效」（credit_history 当前区间起点），便于判断价格新旧
      var from = currentCreditFrom(m.id);
      if (v !== null && from) {
        var fromEl = document.createElement('span');
        fromEl.className = 'cat-credit-from';
        fromEl.textContent = '（' + from + '）';
        cEl.appendChild(fromEl);
      }
      item.appendChild(idEl);
      item.appendChild(cEl);
      // 悬浮事件绑在整行上：名称或系数区域任意位置进入都出同一份详情
      bindCatTip(item, m, idEl);
      box.appendChild(item);
    });
    fitCatalogCreditCol();  // 先定列宽，再按剩余宽度适配名称字号
    fitCatalogNames();
  }

  // ---------- Credit 列宽自适应：贴合实际内容，不留大片空白 ----------
  /** 列宽取「列头文字（含排序箭头）」与「所有行 系数+生效日」中的最宽者 + 2px 余量，
   *  写入 --cat-credit-col 供列头与数据行共用；内容变化（有/无生效日、数值位数）后自动跟随。
   *  注意：不能用 scrollWidth 量——它会被当前列宽下限卡住，测出来永远不小于现值；
   *  这里先临时置为 max-content 让列按内容撑开，量到真实宽度后再回写像素值 */
  function fitCatalogCreditCol() {
    var list = $('catalog-list');
    var box = $('catalog-grid');
    if (!list || !box) return;
    if (!box.clientWidth) return;  // 收起态列表隐藏，量不到宽度，跳过（展开后会重算）
    list.style.setProperty('--cat-credit-col', 'max-content');
    var max = 0;
    var head = list.querySelector('.catalog-list-head .cat-col[data-cat-sort="credit"]');
    if (head) max = Math.max(max, head.getBoundingClientRect().width);  // 列头不能被裁
    Array.prototype.forEach.call(box.querySelectorAll('.cat-credit'), function (el) {
      max = Math.max(max, el.getBoundingClientRect().width);            // max-content 下即内容宽度
    });
    if (max > 0) list.style.setProperty('--cat-credit-col', Math.ceil(max) + 2 + 'px');
  }

  // ---------- 名称自适应字号：尽量单行，实在放不下才折行 ----------
  // 默认 11px（见 .cat-id），折行的名称逐级缩小到这些值；都试过仍放不下就保留折行（完整显示，绝不截断）
  var CATALOG_NAME_STEPS = [10.5, 10, 9.5, 9];
  var catalogFitTimer = null;

  /** 名称是否已折行：内容高度明显超过单行行高（line-height 由 .cat-id 给出） */
  function catIdWrapped(el) {
    var lh = parseFloat(window.getComputedStyle(el).lineHeight);
    return lh > 0 && el.getBoundingClientRect().height > lh * 1.2;
  }

  /** 让可用模型名尽量单行：先回到 CSS 默认字号重新测量，再按需逐级缩小。
   *  宽度变化（窗口缩放、侧栏展收）后需重跑，故同时挂在 resize 上（防抖） */
  function fitCatalogNames() {
    var box = $('catalog-grid');
    if (!box) return;
    Array.prototype.forEach.call(box.querySelectorAll('.cat-id'), function (el) {
      el.style.fontSize = '';  // 复位到 CSS 默认值，避免沿用上一轮的缩小结果
      for (var i = 0; i < CATALOG_NAME_STEPS.length && catIdWrapped(el); i++) {
        el.style.fontSize = CATALOG_NAME_STEPS[i] + 'px';
      }
    });
  }

  function onCatalogResize() {
    clearTimeout(catalogFitTimer);
    catalogFitTimer = setTimeout(function () {
      var rail = $('card-catalog');
      // 收起态列表是 display:none，测出来高度为 0 会误判，直接跳过（展开后会再算）
      if (!rail || rail.classList.contains('collapsed')) return;
      fitCatalogCreditCol();
      fitCatalogNames();
    }, 150);
  }

  // ---------- 明细表 ----------
  var SORT_KEYS = {
    // 按「显示出来的名称」排序，避免视觉顺序与点击列头的结果不一致
    model: function (r) { return r._displayName || r.model; },    request_count: function (r) { return r.request_count; },
    input_uncached: function (r) { return r._uncached; },
    cached_tokens: function (r) { return r.cached_tokens; },
    rsp_tokens: function (r) { return r.rsp_tokens; },
    total_tokens: function (r) { return r.total_tokens; },
    cache_hit_rate: function (r) { return r._cacheRate; },
    credit: function (r) { return r._credit; },
    credit_input: function (r) { return r._creditInput; },
    credit_cached: function (r) { return r._creditCached; },
    credit_output: function (r) { return r._creditOutput; },
    share: function (r) { return r.share }
  };

  /** 目录（id→名称映射）就绪后，补绘依赖它的视图：模型分布图 + 明细表。
   *  /v1/models 常常比 by-model 晚返回，两处会先用 id 渲染；目录到货后不重绘就会出现
   *  「左侧列表已是名称、右侧仍是 id」的不一致（此前只补绘了 Credit 相关视图） */
  function refreshNameDependentViews() {
    var list = state.cache.model;
    if (!list || !list.length) return;
    renderModelChart(list);
    renderTable(list);   // renderTable 内部会按当前目录重算 _displayName
  }

  function renderTable(list) {
    var card = $('card-table');
    if (!list.length) { setCardState(card, 'empty'); renderTbody([]); return; }
    setCardState(card, 'ready');
    // by-model 已返回 cached_tokens：拆 输入(未命中) = req - cached，命中率逐模型可算；
    // Credit 按日分段：Σ 当日总Tokens × 当日生效系数 ÷ 1e6（无 daily/系数时降级，见 modelCreditUsage）
    var rows = list.map(function (r) {
      var c = Object.assign({}, r);
      var cached = r.cached_tokens || 0;
      c._uncached = Math.max((r.req_tokens || 0) - cached, 0);
      c._cacheRate = r.req_tokens > 0 ? cached / r.req_tokens : null;
      c._credit = modelCreditUsage(r);
      c._creditBreakdown = r.credit_breakdown || null;
      c._creditInput = r.credit_breakdown ? r.credit_breakdown.input : null;
      c._creditCached = r.credit_breakdown ? r.credit_breakdown.cached : null;
      c._creditOutput = r.credit_breakdown ? r.credit_breakdown.output : null;
      return c;
    });
    // 展示名在整表范围内算一次（同名冲突补厂商前缀），表格 / 排序 / CSV 共用同一份，
    // 保证「看到的顺序」=「点列头排序的依据」
    var names = displayNamesFor(rows);
    rows.forEach(function (r, i) { r._displayName = names[i]; });
    state.tableRows = rows;
    sortAndRender();
  }

  function sortAndRender() {
    var key = state.tableSort.key, dir = state.tableSort.dir;
    var getter = SORT_KEYS[key] || SORT_KEYS.total_tokens;
    var rows = state.tableRows.slice().sort(function (a, b) {
      var va = getter(a), vb = getter(b);
      if (va === null || va === undefined) return 1;
      if (vb === null || vb === undefined) return -1;
      if (typeof va === 'string') return va.localeCompare(vb) * dir;
      return (va - vb) * dir;
    });
    renderTbody(rows);
    // 更新列头排序指示
    var ths = document.querySelectorAll('#model-table th[data-key]');
    Array.prototype.forEach.call(ths, function (th) {
      th.classList.remove('sort-asc', 'sort-desc');
      if (th.getAttribute('data-key') === key) {
        th.classList.add(dir === 1 ? 'sort-asc' : 'sort-desc');
      }
    });
  }

  function renderTbody(rows) {
    var tbody = $('model-tbody');
    tbody.innerHTML = '';
    rows.forEach(function (r) {
      var tr = document.createElement('tr');
      // _displayName 由 renderTable 按当前目录算好；缺失时现场兜底，避免回落到 id
      var nameTd = td(r._displayName || modelDisplayName(r.model));
      if (nameTd.textContent !== r.model) nameTd.title = r.model;
      tr.appendChild(nameTd);
      tr.appendChild(td(F.fullNumber(r.request_count), 'num'));
      tr.appendChild(td(F.fullNumber(r._uncached), 'num col-tokens'));
      tr.appendChild(td(F.fullNumber(r.cached_tokens || 0), 'num col-tokens'));
      tr.appendChild(td(F.fullNumber(r.rsp_tokens), 'num col-tokens'));
      tr.appendChild(td(F.fullNumber(r.total_tokens), 'num col-tokens'));
      var cTd = td(F.credit(r._credit), 'num col-credit');
      if (r._creditBreakdown) {
        var b = r._creditBreakdown;
        cTd.title = '输入未命中 ' + b.input.toFixed(4) + ' · 缓存命中 ' + b.cached.toFixed(4) +
                    ' · 输出 ' + b.output.toFixed(4) + ' Credit';
      } else if (r._credit === null) {
        cTd.title = '后端未提供计量数据（目录外模型 / 价目或折扣缺失）';
      }
      tr.appendChild(td(F.credit(r._creditInput), 'num col-credit'));
      tr.appendChild(td(F.credit(r._creditCached), 'num col-credit'));
      tr.appendChild(td(F.credit(r._creditOutput), 'num col-credit'));
      tr.appendChild(cTd);
      tr.appendChild(td(r._cacheRate === null ? '--' : F.hitRate(r._cacheRate), 'num'));
      tr.appendChild(td(F.hitRate(r.share), 'num'));
      tbody.appendChild(tr);
    });
  }

  function td(text, cls) {
    var el = document.createElement('td');
    el.textContent = text;
    if (cls) el.className = cls;
    return el;
  }

  // ---------- CSV 导出 ----------
  function exportCsv() {
    if (!state.tableRows.length) return;
    // 与页面一致：首列名称；模型 ID 紧跟在名称之后，便于对照又便于回溯真实 id
    var header = ['模型名称', '模型 ID', '请求数', '输入 Tokens（缓存未命中）', '输入 Tokens（缓存命中）', '输出 Tokens', 'Tokens 合计', 'Credit 输入（缓存未命中）', 'Credit 输入（缓存命中）', 'Credit 输出', 'Credit 合计', '缓存命中率', '占比'];
    var key = state.tableSort.key, dir = state.tableSort.dir;
    var getter = SORT_KEYS[key] || SORT_KEYS.total_tokens;
    var rows = state.tableRows.slice().sort(function (a, b) {
      var va = getter(a), vb = getter(b);
      if (va === null || va === undefined) return 1;
      if (vb === null || vb === undefined) return -1;
      if (typeof va === 'string') return va.localeCompare(vb) * dir;
      return (va - vb) * dir;
    });
    var lines = [header.join(',')];
    rows.forEach(function (r) {
      lines.push([
        csvEscape(r._displayName || r.model),
        csvEscape(r.model),
        r.request_count,
        r._uncached,
        r.cached_tokens || 0,
        r.rsp_tokens,
        r.total_tokens,
        r._creditInput === null ? '--' : r._creditInput.toFixed(4),
        r._creditCached === null ? '--' : r._creditCached.toFixed(4),
        r._creditOutput === null ? '--' : r._creditOutput.toFixed(4),
        r._credit === null ? '--' : r._credit.toFixed(4),
        r._cacheRate === null ? '--' : F.hitRate(r._cacheRate),
        F.hitRate(r.share)
      ].join(','));
    });
    // UTF-8 BOM 保证 Excel 打开中文不乱码
    var blob = new Blob(['\ufeff' + lines.join('\r\n')], { type: 'text/csv;charset=utf-8' });
    var a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'usage-models-' + state.period + '-' + F.todayStr() + '.csv';
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(function () { URL.revokeObjectURL(a.href); }, 1000);
  }

  function csvEscape(s) {
    s = String(s == null ? '' : s);
    if (/[",\n]/.test(s)) return '"' + s.replace(/"/g, '""') + '"';
    return s;
  }

  // ---------- 手动刷新（10 秒冷却） ----------
  function manualRefresh() {
    if (state.cooldownLeft > 0) return;
    // 请求在途时点击不生效（loadAll 会早退），也不启动冷却，避免白锁 10 秒
    if (state.inFlight) return;
    loadAll();
    state.cooldownLeft = 10;
    var btn = $('btn-refresh');
    btn.disabled = true;
    tickCooldown();
  }

  function tickCooldown() {
    var btn = $('btn-refresh');
    if (state.cooldownLeft <= 0) {
      btn.disabled = false;
      btn.textContent = '刷新';
      return;
    }
    btn.textContent = '刷新(' + state.cooldownLeft + 's)';
    state.cooldownLeft--;
    state.cooldownTimer = setTimeout(tickCooldown, 1000);
  }

  // ---------- Header 提示 ----------
  function showHeaderNotice(msg, kind) {
    var el = $('header-notice');
    el.textContent = msg;
    el.className = 'header-notice notice-' + (kind || 'info');
    show(el);
  }
  function hideHeaderNotice() { hide($('header-notice')); }

  // ---------- 连通徽标 ----------
  /**
   * 调稳定的 /v1/models 探测连通性：
   * 成功 → 绿勾 + 消费者 ID，落库目录并写缓存；403（超量封禁等）→ 橙色受限徽标，
   * 目录回退 localStorage 缓存（无缓存则空目录），仍然进面板查用量；
   * 其他失败 → 红叉 + 未连接
   */
  function refreshConnBadge() {
    var badge = $('header-conn'), label = $('header-consumer');
    if (!badge || !state.cfg) return;
    badge.className = 'conn-badge conn-pending';
    label.textContent = '连接中…';
    badge.title = '正在调用 /v1/models 检测网关连通性…';
    API.testConnection(state.cfg).then(function (r) {
      if (r.ok && !r.restricted) {
        state.consumer = r.consumer;
        CACHE.saveConsumer(state.cfg.gatewayBaseUrl, r.consumer);
        setModelCatalog(r.models);
        state.catalogSyncedAt = new Date();
        CACHE.saveCatalog(state.cfg.gatewayBaseUrl, r.models);
        badge.className = 'conn-badge conn-ok';
        label.textContent = r.consumer || '已连接';
        badge.title = '已连接网关，鉴权通过\n消费者：' + (r.consumer || '-') +
          '\n可用模型 ' + r.models.length + ' 个：' + r.modelIds.join('、');
        renderModelCatalog(r.models);
        // 目录载入后 Credit 系数才可用，补渲染用量卡/趋势 Credit 折线/月进度条（消除与 by-model 的竞态）
        refreshNameDependentViews();
        if (state.cache.model) renderCreditKpi(state.cache.model);
        rerenderTrendWithCredit();
        if (state.cache.byModelMonth) renderQuotaBar(state.cache.byModelMonth);
      } else if (r.ok && r.restricted) {
        // Key 有效但被限制（如超量临时封禁）：consumer/目录回退缓存，用量接口照常尝试
        var cached = CACHE.readCatalog(state.cfg.gatewayBaseUrl);
        state.consumer = CACHE.readConsumer(state.cfg.gatewayBaseUrl) || '';
        if (cached) {
          setModelCatalog(cached.models);
          state.catalogSyncedAt = new Date(cached.syncedAt);
          renderModelCatalog(cached.models);
        } else {
          setModelCatalog([]);
          state.catalogSyncedAt = null;
          renderModelCatalog([]);
        }
        badge.className = 'conn-badge conn-restricted';
        label.textContent = state.consumer || '受限访问';
        badge.title = '网关鉴权通过，但 /v1/models 返回 403（Key 可能因超量被临时封禁）\n' +
          '消费者：' + (state.consumer || '未知（无缓存）') +
          '\n模型目录' + (cached ? '来自缓存（同步于 ' + F.dateTime(state.catalogSyncedAt) + '）' : '暂无缓存可用') +
          '\n用量数据若拉取失败将展示最近缓存';
        refreshNameDependentViews();  // 缓存目录同样要让表格/图表按名称重绘
        if (state.cache.model) renderCreditKpi(state.cache.model);
        rerenderTrendWithCredit();
        if (state.cache.byModelMonth) renderQuotaBar(state.cache.byModelMonth);
      } else {
        badge.className = 'conn-badge conn-fail';
        label.textContent = '未连接';
        badge.title = '网关连通性检测失败：' + ((r.error && r.error.message) || '未知错误');
      }
    });
  }

  // ---------- 引导视图 ----------
  function initOnboarding() {
    var keyInput = $('onboard-key');
    $('onboard-toggle-key').addEventListener('click', function () {
      var isPwd = keyInput.type === 'password';
      keyInput.type = isPwd ? 'text' : 'password';
      this.textContent = isPwd ? '隐藏' : '显示';
    });

    $('onboard-test').addEventListener('click', function () {
      var btn = this;
      var err = $('onboard-error');
      hide(err);
      var cfg = Object.assign({}, C.DEFAULTS, {
        gatewayBaseUrl: $('onboard-url').value.trim(),
        apiKey: keyInput.value.trim(),
        dailyCreditLimit: numField($('onboard-daily-limit')),
        weeklyCreditLimit: numField($('onboard-weekly-limit')),
        monthlyCreditLimit: numField($('onboard-monthly-limit'))
      });
      var v = C.validate(cfg);
      if (!v.ok) { err.textContent = v.errors[0]; show(err); return; }

      btn.disabled = true;
      btn.textContent = '测试中…';
      API.testConnection(cfg).then(function (r) {
        btn.disabled = false;
        btn.textContent = '测试连接';
        if (r.ok && !r.restricted) {
          state.cfg = cfg;
          state.consumer = r.consumer;
          setModelCatalog(r.models);
          // 询问是否记住到 localStorage
          if (confirm('连接成功！网关鉴权通过\n消费者：' + (r.consumer || '-') +
            '\n可用模型 ' + r.models.length + ' 个：' + r.modelIds.join('、') +
            '\n\n是否将配置保存到浏览器 localStorage？\n（下次打开免输入；选择"取消"则仅本次会话生效）')) {
            C.saveLocal(cfg);
          }
          enterPanel();
        } else if (r.ok && r.restricted) {
          // 403：Key 有效但被限制（如超量临时封禁），放行进面板；consumer/目录回退缓存
          state.cfg = cfg;
          var cached = CACHE.readCatalog(cfg.gatewayBaseUrl);
          state.consumer = CACHE.readConsumer(cfg.gatewayBaseUrl) || '';
          if (cached) {
            setModelCatalog(cached.models);
            state.catalogSyncedAt = new Date(cached.syncedAt);
          } else {
            setModelCatalog([]);
            state.catalogSyncedAt = null;
          }
          enterPanel();
        } else {
          var e = r.error || {};
          if (e.code === 'unauthorized') {
            err.textContent = 'API Key 无效（401），请检查后重试';
          } else if (e.code === 'network' || e.code === 'timeout') {
            err.textContent = e.message + '。若通过 file:// 打开，请确认网关已放行 CORS（Access-Control-Allow-Origin: *）';
          } else {
            err.textContent = e.message || '连接失败';
          }
          show(err);
        }
      });
    });
  }

  function enterPanel() {
    switchView('panel');
    applyTheme(false);
    watchHeaderHeight(); // 面板刚可见时页头高度才可测，进入面板后再量一次
    preloadFromCache();
    refreshConnBadge();
    loadAll();
  }

  /** 离线优先：进面板同步预载缓存 consumer/目录（testConnection 未返回时也能渲染 Credit 与目录表） */
  function preloadFromCache() {
    if (!state.cfg) return;
    if (!state.consumer) state.consumer = CACHE.readConsumer(state.cfg.gatewayBaseUrl) || '';
    if (!state.modelCatalog.length) {
      var cat = CACHE.readCatalog(state.cfg.gatewayBaseUrl);
      if (cat) {
        setModelCatalog(cat.models);
        state.catalogSyncedAt = new Date(cat.syncedAt);
        renderModelCatalog(cat.models);
      }
    }
  }

  // ---------- 设置抽屉 ----------
  function openDrawer() {
    var cfg = state.cfg || C.load();
    $('set-url').value = cfg.gatewayBaseUrl || '';
    $('set-key').value = cfg.apiKey || '';
    $('set-trenddays').value = cfg.trendDays || 14;
    $('set-theme').value = cfg.theme || 'auto';
    $('set-numstyle').value = cfg.numberStyle || 'wan';
    $('set-daily-limit').value = cfg.dailyCreditLimit == null ? '' : cfg.dailyCreditLimit;
    $('set-weekly-limit').value = cfg.weeklyCreditLimit == null ? '' : cfg.weeklyCreditLimit;
    $('set-monthly-limit').value = cfg.monthlyCreditLimit == null ? '' : cfg.monthlyCreditLimit;
    $('set-masked').textContent = cfg.apiKey ? '当前 Key：' + F.maskKey(cfg.apiKey) : '';
    hide($('set-message'));
    show($('drawer-mask'));
    show($('drawer'));
  }

  function closeDrawer() {
    hide($('drawer-mask'));
    hide($('drawer'));
  }

  /** 数字输入读取：空串返回 ''（语义=不限），否则返回 Number（负数交由校验层拦截） */
  function numField(input) {
    var v = String(input.value || '').trim();
    if (v === '') return '';
    return Number(v);
  }

  function drawerCollect() {
    return {
      gatewayBaseUrl: $('set-url').value.trim(),
      apiKey: $('set-key').value.trim(),
      trendDays: Number($('set-trenddays').value),
      theme: $('set-theme').value,
      numberStyle: $('set-numstyle').value,
      dailyCreditLimit: numField($('set-daily-limit')),
      weeklyCreditLimit: numField($('set-weekly-limit')),
      monthlyCreditLimit: numField($('set-monthly-limit'))
    };
  }

  function drawerMessage(msg, ok) {
    var el = $('set-message');
    el.textContent = msg;
    el.className = 'drawer-message ' + (ok ? 'msg-ok' : 'msg-error');
    show(el);
  }

  function initDrawer() {
    $('btn-settings').addEventListener('click', openDrawer);
    $('drawer-close').addEventListener('click', closeDrawer);
    $('drawer-mask').addEventListener('click', closeDrawer);

    var keyInput = $('set-key');
    $('set-toggle-key').addEventListener('click', function () {
      var isPwd = keyInput.type === 'password';
      keyInput.type = isPwd ? 'text' : 'password';
      this.textContent = isPwd ? '隐藏' : '显示';
    });

    $('set-test').addEventListener('click', function () {
      var cfg = drawerCollect();
      var v = C.validate(cfg);
      if (!v.ok) { drawerMessage(v.errors[0]); return; }
      var btn = this;
      btn.disabled = true;
      btn.textContent = '测试中…';
      API.testConnection(cfg).then(function (r) {
        btn.disabled = false;
        btn.textContent = '测试连接';
        if (r.ok && !r.restricted) {
          drawerMessage('连接成功 · 消费者 ' + (r.consumer || '-') +
            ' · 可用模型 ' + r.models.length + ' 个：' + r.modelIds.join('、'), true);
        } else if (r.ok && r.restricted) {
          drawerMessage('鉴权通过，但 /v1/models 返回 403（Key 可能因超量被临时封禁）；用量查询不受影响', true);
        } else {
          drawerMessage((r.error && r.error.message) || '连接失败');
        }
      });
    });

    $('set-save').addEventListener('click', function () {
      var cfg = drawerCollect();
      var v = C.validate(cfg);
      if (!v.ok) { drawerMessage(v.errors[0]); return; }
      C.saveLocal(cfg);
      state.cfg = cfg;
      applyTheme(true);
      refreshConnBadge();
      drawerMessage('已保存到浏览器 localStorage', true);
      setTimeout(function () { closeDrawer(); loadAll(); }, 600);
    });

    $('set-clear').addEventListener('click', function () {
      C.clearLocal();
      drawerMessage('已清除浏览器中保存的配置（config.js 仍生效）', true);
    });
  }
  // ---------- 启动 ----------
  function init() {
    // http:// 协议打开的黄色警告横幅（file:// 与 https:// 不提示）
    if (location.protocol === 'http:') show($('insecure-banner'));

    // Credit 计量口径升级公告：点击关闭并记忆（一次性提示）
    var up = $('upgrade-notice');
    if (up && !localStorage.getItem('notice-credit-v2-dismissed')) {
      up.title = '点击关闭且不再提示';
      up.addEventListener('click', function () {
        localStorage.setItem('notice-credit-v2-dismissed', '1');
        hide(up);
      });
      show(up);
    }

    // 周期切换
    Array.prototype.forEach.call(document.querySelectorAll('#period-seg button'), function (btn) {
      btn.addEventListener('click', function () {
        var p = this.getAttribute('data-period');
        if (p === state.period) return;
        state.period = p;
        Array.prototype.forEach.call(document.querySelectorAll('#period-seg button'), function (b) {
          b.classList.toggle('active', b.getAttribute('data-period') === p);
        });
        loadAll();
      });
    });

    // 主题切换
    ['light', 'dark', 'auto'].forEach(function (t) {
      $('theme-' + t).addEventListener('click', function () { setTheme(t); });
    });

    $('btn-refresh').addEventListener('click', manualRefresh);
    $('btn-export').addEventListener('click', exportCsv);

    // 表格排序
    Array.prototype.forEach.call(document.querySelectorAll('#model-table th[data-key]'), function (th) {
      th.addEventListener('click', function () {
        var key = this.getAttribute('data-key');
        if (state.tableSort.key === key) state.tableSort.dir *= -1;
        else state.tableSort = { key: key, dir: key === 'model' ? 1 : -1 };
        sortAndRender();
      });
    });

    // 可用模型目录排序：直接点列头（模型 / Credit 系数），每个列头三态循环（不排序 → 正序 → 倒序），
    // 两列互斥；记住上次选择，切换即本地重排（无需重新请求）
    state.catalogSort = readCatalogSort();
    syncCatalogSortUI();
    Array.prototype.forEach.call(document.querySelectorAll('#catalog-list .catalog-list-head .cat-col'), function (btn) {
      btn.addEventListener('click', function () {
        var key = this.getAttribute('data-cat-sort');
        if (!CATALOG_SORT_NAMES[key]) return;
        var next = nextCatalogSort(key);
        if (next === state.catalogSort) return;
        state.catalogSort = next;
        saveCatalogSort(next);
        if (state.modelCatalog.length) renderModelCatalog(state.modelCatalog);
        else syncCatalogSortUI();
      });
    });

    initOnboarding();
    initDrawer();
    initQuotaCard();
    initCatalogRail();
    initCatTip();
    initCatSearch();
    watchHeaderHeight();
    applyTheme(false);

    // 配置加载与校验：localStorage > config.js
    var cfg = C.load();
    var v = C.validate(cfg);
    if (v.ok) {
      state.cfg = {
        gatewayBaseUrl: cfg.gatewayBaseUrl.trim().replace(/\/+$/, ''),
        apiKey: cfg.apiKey.trim(),
        trendDays: cfg.trendDays !== undefined ? Number(cfg.trendDays) : 14,
        theme: cfg.theme || 'auto',
        numberStyle: cfg.numberStyle || 'wan',
        dailyCreditLimit: toNum(cfg.dailyCreditLimit),
        weeklyCreditLimit: toNum(cfg.weeklyCreditLimit),
        monthlyCreditLimit: toNum(cfg.monthlyCreditLimit)
      };
      enterPanel();
    } else {
      // 预填已有值，展示首个错误原因
      $('onboard-url').value = cfg.gatewayBaseUrl || '';
      $('onboard-key').value = cfg.apiKey || '';
      if (cfg.gatewayBaseUrl || cfg.apiKey) {
        var err = $('onboard-error');
        err.textContent = '配置校验未通过：' + v.errors[0];
        show(err);
      }
      switchView('onboarding');
    }
  }

  // ECharts 未加载成功时进入面板会报错，这里兜底提示
  if (!window.echarts) {
    window.addEventListener('load', function () {
      if (!window.echarts) {
        var err = $('onboard-error');
        if (err) { err.textContent = 'ECharts 加载失败（CDN 不可达），图表将无法显示'; }
      }
    });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
