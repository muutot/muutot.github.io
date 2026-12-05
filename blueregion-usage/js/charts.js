/**
 * ECharts 封装：初始化、深浅主题、resize、销毁重建
 * 深色用 ECharts 内置 dark 主题；主题切换时 dispose 后重新 init
 */
(function () {
  'use strict';

  var instances = {}; // name -> echarts instance
  var observers = {}; // name -> ResizeObserver（容器尺寸变化时自动 resize，如切周期 grid 重排）

  function isDark() {
    return document.documentElement.getAttribute('data-theme') === 'dark';
  }

  /**
   * 获取图表实例：已存在则复用（仅 setOption 数据过渡，无重复入场动画），
   * 不存在才 init 创建。主题切换时由 disposeAll 清空后走创建路径。
   */
  function init(name, el) {
    if (!el) return null;
    if (instances[name] && !instances[name].isDisposed()) return instances[name];
    var chart = window.echarts.init(el, isDark() ? 'dark' : null, { renderer: 'canvas' });
    instances[name] = chart;
    // 容器尺寸变化（切周期 grid 通铺/窗口缩放/卡片显隐）时自动 resize 画布
    if (window.ResizeObserver && !observers[name]) {
      observers[name] = new ResizeObserver(function () {
        // 隐藏卡片（display:none，如非今日周期的分时卡）尺寸归 0，跳过避免 0×0 resize
        if (el.clientWidth > 0 && instances[name] && !instances[name].isDisposed()) instances[name].resize();
      });
      observers[name].observe(el);
    }
    return chart;
  }

  /** 更新数据：首次渲染播入场动画；复用实例的更新（缓存预载 → 网络覆盖）关动画瞬时完成 */
  function setOption(name, el, option) {
    var chart = init(name, el);
    if (!chart) return;
    if (!chart.__rendered) {
      chart.__rendered = true;
      chart.setOption(option);
    } else {
      // replaceMerge: 数据降级时（如旧后端无 daily/hourly-credit）新 option 少一条 Credit
      // series/副轴/图例项，默认 merge 会把旧组件留在图上，必须按组件类型整体替换
      chart.setOption(Object.assign({ animation: false }, option), {
        lazyUpdate: true,
        replaceMerge: ['series', 'yAxis', 'legend']
      });
    }
  }

  function dispose(name) {
    if (instances[name]) {
      instances[name].dispose();
      delete instances[name];
    }
    if (observers[name]) {
      observers[name].disconnect();
      delete observers[name];
    }
  }

  /** 销毁全部图表（主题切换时调用） */
  function disposeAll() {
    Object.keys(instances).forEach(dispose);
  }

  function resizeAll() {
    Object.keys(instances).forEach(function (k) {
      var inst = instances[k];
      if (!inst || inst.isDisposed()) return;
      var dom = inst.getDom();
      if (dom && dom.clientWidth === 0) return; // 隐藏卡片跳过
      inst.resize();
    });
  }

  // 窗口尺寸变化时统一 resize（防抖）
  var resizeTimer = null;
  window.addEventListener('resize', function () {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(resizeAll, 150);
  });

  // ---- 公共配色（两套主题下都清晰可读）----
  var COLOR_UNCACHED = '#4c9aff';  // 输入·缓存未命中
  var COLOR_CACHED = '#9254de';    // 输入·缓存命中
  var COLOR_RSP = '#36cfc9';       // 输出 tokens
  var COLOR_LINE = '#f7b500';      // 请求数折线
  var COLOR_CREDIT = '#eb2f96';    // 每日 Credit 折线（品红，与请求数金色区分）
  var PALETTE = ['#4c9aff', '#36cfc9', '#f7b500', '#ff7a45', '#9254de', '#73d13d', '#ff85c0', '#40a9ff'];

  /** Credit 副轴刻度：小值保留两位小数并去掉尾零，大值收成 k，避免坐标轴标签过宽 */
  function creditAxisLabel(v) {
    if (v === null || v === undefined || !isFinite(Number(v))) return '';
    v = Number(v);
    if (Math.abs(v) >= 1000) return (v / 1000).toFixed(1) + 'k';
    return String(Number(v.toFixed(2)));
  }

  /** 刻度文字粗略像素宽（12px 字号：ASCII 约 6.5px，中文 11px），用于右轴间距自适应 */
  function approxWidth(s) {
    var w = 0;
    s = String(s);
    for (var i = 0; i < s.length; i++) w += s.charCodeAt(i) > 0xFF ? 11 : 6.5;
    return w;
  }

  function baseTooltip() {
    return {
      trigger: 'axis',
      backgroundColor: isDark() ? '#2b2f36' : '#fff',
      borderColor: isDark() ? '#444' : '#ddd',
      textStyle: { color: isDark() ? '#e8e8e8' : '#333', fontSize: 12 }
    };
  }

  /**
   * token 三类堆叠柱 + 请求数折线（副轴）的通用 option
   * items: [{ label, tipTitle, uncached, cached, rsp, cnt, complete }]
   * opts.credit: 与 items 等长的每日 Credit 数组（仅趋势图传入，分时图不传；无值用 null 断线）
   * 未完结桶（complete=false）柱子降透明度
   */
  function stackOption(items, fmt, opts) {
    opts = opts || {};
    var creditSrc = opts.credit || [];
    var labels = [], uncached = [], cached = [], rsp = [], cnt = [], credit = [];
    var hasCredit = false;
    var maxCnt = 0;
    items.forEach(function (it, idx) {
      labels.push(it.label);
      var barStyle = it.complete === false ? { opacity: 0.45 } : undefined;
      uncached.push({ value: it.uncached, itemStyle: barStyle });
      cached.push({ value: it.cached, itemStyle: barStyle });
      rsp.push({ value: it.rsp, itemStyle: barStyle });
      cnt.push(it.cnt);
      if (it.cnt > maxCnt) maxCnt = it.cnt;
      var cv = creditSrc[idx];
      if (typeof cv === 'number' && isFinite(cv)) {
        hasCredit = true;
        credit.push(cv);
      } else {
        credit.push(null);
      }
    });
    var legendData = ['输入（缓存未命中）', '输入（缓存命中）', '输出 Tokens', '请求数'];
    var colors = [COLOR_UNCACHED, COLOR_CACHED, COLOR_RSP, COLOR_LINE];
    // 第三轴（Credit）间距按请求数刻度宽度自适应：4 位数保持 42px，出现 5 位数再往外让
    var rightOffset = Math.max(42, Math.ceil(approxWidth(fmt.abbrev(maxCnt)) + 12));
    var yAxis = [
      { type: 'value', axisLabel: { formatter: function (v) { return fmt.abbrev(v); } } },
      // 请求数刻度染成折线金色，与 Credit 轴（品红刻度）对称，避免两个右轴无从区分
      {
        type: 'value',
        splitLine: { show: false },
        axisLabel: { color: COLOR_LINE, formatter: function (v) { return fmt.abbrev(v); } }
      }
    ];
    var series = [
      { name: '输入（缓存未命中）', type: 'bar', stack: 'tokens', data: uncached, barMaxWidth: 32 },
      { name: '输入（缓存命中）', type: 'bar', stack: 'tokens', data: cached, barMaxWidth: 32 },
      { name: '输出 Tokens', type: 'bar', stack: 'tokens', data: rsp, barMaxWidth: 32 },
      { name: '请求数', type: 'line', yAxisIndex: 1, data: cnt, smooth: true, symbolSize: 6, lineStyle: { width: 2 } }
    ];
    if (hasCredit) {
      legendData.push('Credit');
      colors.push(COLOR_CREDIT);
      yAxis.push({
        type: 'value',
        position: 'right',
        offset: rightOffset,
        splitLine: { show: false },
        axisLabel: { color: COLOR_CREDIT, formatter: creditAxisLabel }
      });
      series.push({
        name: 'Credit',
        type: 'line',
        yAxisIndex: 2,
        data: credit,
        smooth: true,
        symbolSize: 6,
        lineStyle: { width: 2.5 },
        itemStyle: { color: COLOR_CREDIT },
        // 非本月日期 / 当日无生效价目时保持断点，不能画成 0
        connectNulls: false
      });
    }
    // 图例用短名让 5 项在半宽卡片一屏放下，避免 Credit 被翻到第 2 页；tooltip 仍显示全称
    var SHORT_LEGEND = {
      '输入（缓存未命中）': '输入未命中',
      '输入（缓存命中）': '输入命中',
      '输出 Tokens': '输出'
    };
    var legend = {
      data: legendData,
      top: 0,
      itemGap: 12,
      textStyle: { fontSize: 12 },
      formatter: function (name) { return SHORT_LEGEND[name] || name; }
    };
    // 极窄屏仍放不下时保留滚动图例兜底，不挤压绘图区
    if (hasCredit) legend.type = 'scroll';
    return {
      color: colors,
      tooltip: Object.assign(baseTooltip(), {
        formatter: function (params) {
          var idx = params[0].dataIndex;
          var it = items[idx];
          var html = it.tipTitle + (it.complete === false ? '（进行中）' : '') + '<br/>';
          params.forEach(function (p) {
            var isCredit = p.seriesName === 'Credit';
            var text = isCredit
              ? (p.value === null || p.value === undefined ? '--' : fmt.credit(p.value))
              : fmt.fullNumber(p.value);
            html += p.marker + p.seriesName + '：' + text + '<br/>';
          });
          var totalIn = it.uncached + it.cached;
          html += '输入合计：' + fmt.fullNumber(totalIn)
            + '（缓存命中 ' + fmt.hitRate(totalIn > 0 ? it.cached / totalIn : null) + '）';
          return html;
        }
      }),
      legend: legend,
      // 右侧留白随第三轴偏移自适应，容纳请求数与 Credit 两列刻度
      grid: {
        left: 8,
        right: hasCredit ? Math.ceil(rightOffset) + 26 : 16,
        top: 40,
        bottom: 28,
        containLabel: true
      },
      // hideOverlap: 标签密集 (月视图 31 天/分时 24 小时) 时自动抽稀, 避免 axisLabel 互相重叠
      xAxis: { type: 'category', data: labels, axisTick: { alignWithLabel: true }, axisLabel: { hideOverlap: true } },
      yAxis: yAxis,
      series: series
    };
  }

  /**
   * 每日用量趋势：输入拆分为 缓存未命中/缓存命中（OpenAI 规范 req 含命中），
   * 与输出三类堆叠 + 请求数折线；creditByDate（date -> Credit）非空时叠加每日 Credit 折线。
   * Credit 仅覆盖当前自然月（1 日至今），趋势窗口超出本月的日期留空断线。
   */
  function trendOption(rows, fmt, creditByDate) {
    var items = rows.map(function (r) {
      var cached = r.cached_tokens || 0;
      return {
        label: fmt.shortDate(r.date),
        tipTitle: r.date,
        uncached: Math.max((r.req_tokens || 0) - cached, 0),
        cached: cached,
        rsp: r.rsp_tokens || 0,
        cnt: r.request_count || 0,
        complete: r.complete
      };
    });
    var credit = rows.map(function (r) {
      return creditByDate ? creditByDate[r.date] : null;
    });
    return stackOption(items, fmt, { credit: credit });
  }

  /** 今日分时：整点小时桶，当前未完结小时降透明度；creditByTs（ts -> Credit）非空时叠加逐时 Credit */
  function hourlyOption(rows, fmt, creditByTs) {
    var items = rows.map(function (r) {
      var cached = r.cached_tokens || 0;
      return {
        label: fmt.hourLabel(r.ts),
        tipTitle: fmt.hourLabel(r.ts) + ' - ' + fmt.hourLabel(r.ts + 3600),
        uncached: Math.max((r.req_tokens || 0) - cached, 0),
        cached: cached,
        rsp: r.rsp_tokens || 0,
        cnt: r.request_count || 0,
        complete: r.complete
      };
    });
    var credit = rows.map(function (r) {
      return creditByTs ? creditByTs[r.ts] : null;
    });
    return stackOption(items, fmt, { credit: credit });
  }

  /** 模型分布：横向条形图，Top 10，其余合并"其他"；按 total_tokens 降序 */
  /** 用 canvas 量出这批模型名在该字号下的最宽像素，用于自适应 y 轴标签区：
   *  名称短 → 标签区窄、柱子长；名称长 → 标签区宽、尽量不截断。
   *  maxWidth 同时限制不挤压柱状绘图区（窄屏时尤其重要）。无法测量时退回 maxWidth。 */
  function measureLabelWidth(names, fontSize, maxWidth) {
    var w = 0;
    try {
      var ctx = document.createElement('canvas').getContext('2d');
      ctx.font = fontSize + 'px sans-serif';
      names.forEach(function (n) { w = Math.max(w, ctx.measureText(String(n)).width); });
      w = Math.ceil(w) + 8;   // 留一点内边距，避免贴边截断
    } catch (e) {
      w = maxWidth;
    }
    return Math.max(56, Math.min(Math.round(w), maxWidth));
  }

  function modelBarOption(list, fmt, chartWidth) {
    var sorted = list.slice().sort(function (a, b) { return b.total_tokens - a.total_tokens; });
    var top = sorted.slice(0, 10);
    var rest = sorted.slice(10);
    if (rest.length) {
      top.push({
        model: '其他（' + rest.length + ' 个模型）',
        total_tokens: rest.reduce(function (s, r) { return s + r.total_tokens; }, 0),
        req_tokens: rest.reduce(function (s, r) { return s + (r.req_tokens || 0); }, 0),
        rsp_tokens: rest.reduce(function (s, r) { return s + (r.rsp_tokens || 0); }, 0),
        cached_tokens: rest.reduce(function (s, r) { return s + (r.cached_tokens || 0); }, 0),
        request_count: rest.reduce(function (s, r) { return s + r.request_count; }, 0)
      });
    }
    var names = top.map(function (r) { return r.model; }).reverse();
    var values = top.map(function (r) { return r.total_tokens; }).reverse();
    // 标签字号与标签区宽度：宽度按最长名称自适应，上限为图宽的 42%（图宽未知时按 190px 兜底）
    var LABEL_FONT = 10.5;
    var maxLabelW = chartWidth > 0 ? Math.max(80, Math.min(200, Math.round(chartWidth * 0.42))) : 190;
    var labelW = measureLabelWidth(names, LABEL_FONT, maxLabelW);
    return {
      color: [COLOR_UNCACHED],
      tooltip: {
        trigger: 'item',
        backgroundColor: isDark() ? '#2b2f36' : '#fff',
        borderColor: isDark() ? '#444' : '#ddd',
        textStyle: { color: isDark() ? '#e8e8e8' : '#333', fontSize: 12 },
        formatter: function (p) {
          var d = top[top.length - 1 - p.dataIndex];
          var cached = d.cached_tokens || 0;
          return p.name
            + '<br/>输入（缓存未命中）：' + fmt.fullNumber(Math.max((d.req_tokens || 0) - cached, 0))
            + '<br/>输入（缓存命中）：' + fmt.fullNumber(cached)
            + '<br/>输出：' + fmt.fullNumber(d.rsp_tokens || 0)
            + '<br/>请求数：' + fmt.fullNumber(d.request_count || 0);
        }
      },
      grid: { left: 8, right: 52, top: 8, bottom: 8, containLabel: true },
      xAxis: { type: 'value', axisLabel: { formatter: function (v) { return fmt.abbrev(v); } } },
      // 模型名比 id 长：标签区按实际最长名称自适应（上限为图宽 42%，避免挤压柱状区），
      // interval:0 保证每个模型都出标签；仍超长的由 tooltip 兜底显示全名
      yAxis: {
        type: 'category', data: names,
        axisLabel: {
          width: labelW, overflow: 'truncate', fontSize: LABEL_FONT,
          interval: 0, margin: 8
        }
      },
      series: [{
        type: 'bar', data: values, barMaxWidth: 18,
        label: { show: true, position: 'right', formatter: function (p) { return fmt.abbrev(p.value); } },
        itemStyle: { borderRadius: [0, 4, 4, 0] }
      }]
    };
  }

  /** 供应商分布：环形图，中心显示总请求数 */
  function providerDonutOption(list, fmt) {
    var totalReq = list.reduce(function (s, r) { return s + (r.request_count || 0); }, 0);
    var data = list.map(function (r) {
      return { name: r.provider, value: r.total_tokens, requestCount: r.request_count, share: r.share };
    });
    return {
      color: PALETTE,
      tooltip: {
        trigger: 'item',
        backgroundColor: isDark() ? '#2b2f36' : '#fff',
        borderColor: isDark() ? '#444' : '#ddd',
        textStyle: { color: isDark() ? '#e8e8e8' : '#333', fontSize: 12 },
        formatter: function (p) {
          var d = p.data;
          return d.name + '<br/>Tokens：' + fmt.fullNumber(d.value)
            + '<br/>请求数：' + fmt.fullNumber(d.requestCount)
            + '<br/>占比：' + fmt.hitRate(d.share);
        }
      },
      legend: { bottom: 0, type: 'scroll' },
      title: {
        text: fmt.fullNumber(totalReq),
        subtext: '总请求数',
        left: 'center', top: '38%',
        textStyle: { fontSize: 20, fontWeight: 600, color: isDark() ? '#e8e8e8' : '#222' },
        subtextStyle: { fontSize: 12, color: isDark() ? '#999' : '#888' }
      },
      series: [{
        type: 'pie', radius: ['52%', '72%'], center: ['50%', '46%'],
        avoidLabelOverlap: true,
        label: { show: false },
        emphasis: { label: { show: true, formatter: '{b}\n{d}%', fontSize: 13 } },
        data: data
      }]
    };
  }

  window.BRU = window.BRU || {};
  window.BRU.charts = {
    init: init,
    setOption: setOption,
    dispose: dispose,
    disposeAll: disposeAll,
    resizeAll: resizeAll,
    trendOption: trendOption,
    hourlyOption: hourlyOption,
    modelBarOption: modelBarOption,
    providerDonutOption: providerDonutOption,
    isDark: isDark
  };
})();
