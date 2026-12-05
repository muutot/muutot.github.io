/**
 * fetch 封装：鉴权头、10s 超时（AbortController）、错误归一化
 * 归一化错误结构：{ status: Number|null, code: string, message: string }
 *   code: 'unauthorized' | 'http' | 'timeout' | 'network' | 'bad_response'
 */
(function () {
  'use strict';

  var TIMEOUT_MS = 10000;
  var PROBE_TIMEOUT_MS = 5000;
  var PROBE_CACHE_MS = 5000;

  // no-cors 可达性探测结果短缓存: 并发多接口同时失败时共用同一次探测, 5s 内不重探
  var probeCache = { key: '', at: 0, promise: null };

  /**
   * no-cors 模式探测网关可达性。no-cors 不校验 CORS 头, 只要网络层建联成功、
   * 服务端返回任何响应(含被 CORS 拦截的 401)都会 resolve(opaque);
   * 仅域名解析失败 / 连接被拒时 reject。借此区分「地址不可达」与「响应被 CORS 拦截」。
   */
  function probeGateway(base) {
    var ctrl = new AbortController();
    var timer = setTimeout(function () { ctrl.abort(); }, PROBE_TIMEOUT_MS);
    return fetch(base + '/v1/models', { method: 'GET', mode: 'no-cors', signal: ctrl.signal })
      .then(function () { clearTimeout(timer); return true; })
      .catch(function () { clearTimeout(timer); return false; });
  }

  function probeCached(base) {
    var now = Date.now();
    if (probeCache.key === base && (now - probeCache.at) < PROBE_CACHE_MS && probeCache.promise) {
      return probeCache.promise;
    }
    probeCache.key = base;
    probeCache.at = now;
    probeCache.promise = probeGateway(base).catch(function () { return false; });
    return probeCache.promise;
  }

  function normalizeError(err, status) {
    if (err && err.name === 'AbortError') {
      return { status: null, code: 'timeout', message: '请求超时（10 秒未响应）' };
    }
    if (status === 401) {
      return { status: 401, code: 'unauthorized', message: 'API Key 无效或已过期（401）' };
    }
    if (status === 403) {
      // 403 = Key 有效但被限制（如超量临时封禁）：鉴权已通过，仅资源不可访问
      return { status: 403, code: 'restricted', message: 'API Key 有效但被限制访问（403），可能已被临时封禁' };
    }
    if (status === 404) {
      // 404 多为网关地址配置问题 (如多带 /v1 后缀), 给出可操作的排查方向
      return { status: 404, code: 'http', message: '网关返回错误（HTTP 404）：请检查网关地址配置（是否多带 /v1 后缀）' };
    }
    if (typeof status === 'number') {
      return { status: status, code: 'http', message: '网关返回错误（HTTP ' + status + '）' };
    }
    return { status: null, code: 'network', message: '网络失败：地址不可达、CORS 未放行或网关地址有误' };
  }

  /**
   * 发起 GET 请求
   * @param {Object} cfg  含 gatewayBaseUrl / apiKey
   * @param {string} path 如 /v1/usage/summary
   * @param {Object} [params] query 参数
   * @returns {Promise<Object>} 成功 resolve 响应 JSON，失败 reject 归一化错误
   */
  function get(cfg, path, params) {
    return new Promise(function (resolve, reject) {
      // 规范化网关地址: 去尾斜杠, 并容错去掉误填的 /v1 版本后缀
      // (面板请求的 path 自带 /v1 前缀, base 若再带 /v1 会拼出 /v1/v1/... 导致网关 404)
      var base = String(cfg.gatewayBaseUrl || '').replace(/\/+$/, '').replace(/\/v\d+(\.\d+)?$/, '');
      var url;
      try {
        url = new URL(base + path);
        if (params) {
          Object.keys(params).forEach(function (k) {
            if (params[k] !== undefined && params[k] !== null) {
              url.searchParams.set(k, params[k]);
            }
          });
        }
      } catch (e) {
        reject({ status: null, code: 'bad_response', message: '网关地址非法：' + e.message });
        return;
      }

      var ctrl = new AbortController();
      var timer = setTimeout(function () { ctrl.abort(); }, TIMEOUT_MS);

      fetch(url.toString(), {
        method: 'GET',
        headers: { 'Authorization': 'Bearer ' + cfg.apiKey },
        signal: ctrl.signal
      }).then(function (resp) {
        clearTimeout(timer);
        return resp.text().then(function (text) {
          var body = null;
          try { body = text ? JSON.parse(text) : null; } catch (e) { /* 非 JSON */ }
          if (!resp.ok) {
            var nerr = normalizeError(null, resp.status);
            // 优先使用网关统一错误格式中的 message
            if (body && body.error && body.error.message) nerr.message = body.error.message;
            reject(nerr);
            return;
          }
          if (body === null || typeof body !== 'object') {
            reject({ status: resp.status, code: 'bad_response', message: '响应不是合法 JSON' });
            return;
          }
          resolve(body);
        });
      }).catch(function (err) {
        clearTimeout(timer);
        var nerr = normalizeError(err);
        if (nerr.code !== 'network') { reject(nerr); return; }
        // fetch TypeError 有两种可能: 网络层不可达 / 响应被 CORS 拦截(真实状态码被浏览器掩盖)。
        // 网关对鉴权失败的 401 不附加跨域响应头, 错误 Key 在浏览器侧表现为 CORS 错误而非 401——
        // 用 no-cors 探测区分(见 probeGateway), 把「网关可达被拦」指向 Key/跨域配置, 而非笼统的地址不可达
        probeCached(base).then(function (reachable) {
          if (reachable) {
            reject({
              status: null, code: 'network',
              message: '网关可达，但请求被浏览器跨域策略拦截（响应未带 CORS 头）。最常见原因是 API Key 无效——网关对鉴权失败的 401 响应不附加跨域头，浏览器将其误报为网络错误。请核对 API Key；若 Key 确认无误，请检查网关路由的跨域策略'
            });
          } else {
            reject({
              status: null, code: 'network',
              message: '网络失败：网关地址不可达（域名无法解析或连接被拒绝），请检查网关地址'
            });
          }
        });
      });
    });
  }

  // ---- 业务接口 ----
  function summary(cfg, window_) { return get(cfg, '/v1/usage/summary', { window: window_ || 'today' }); }
  function daily(cfg, days) { return get(cfg, '/v1/usage/daily', { days: days }); }
  // daily-credit: 与 daily 同日期范围的逐日 Credit (服务端按 model+provider 当日价目计量);
  // 旧后端无此端点 (404) 时面板静默回退本月 by-model, 不视为加载失败
  function dailyCredit(cfg, days) { return get(cfg, '/v1/usage/daily-credit', { days: days }); }
  function hourly(cfg) { return get(cfg, '/v1/usage/hourly'); }
  // hourly-credit: 与 hourly 同 ts 序列的逐时 Credit; 旧后端 404 时面板不显示 Credit 线
  function hourlyCredit(cfg) { return get(cfg, '/v1/usage/hourly-credit'); }
  function byModel(cfg, window_) { return get(cfg, '/v1/usage/by-model', { window: window_ }); }
  // by-model 行契约: credit=服务端按日生效折后价计量的窗口总量 (null=目录外/价目或折扣缺失),
  // credit_breakdown={input, cached, output} 三类分项 Credit (credit 为 null 时同为 null);
  // daily[{date,...,credit}] 逐日明细: credit=该日 Credit (null=该日无生效价目/折扣;
  // 字段缺省=旧后端), 面板趋势图 Daily Credit 折线与旧面板按日系数自算共用
  function byProvider(cfg, window_) { return get(cfg, '/v1/usage/by-provider', { window: window_ }); }
  function performance(cfg, hours, groupBy) {
    return get(cfg, '/v1/usage/performance', { hours: hours, group_by: groupBy || 'model' });
  }
  /** 模型目录：网关在 key-auth 后注入身份，函数回显 consumer，可用作连通性探测 */
  function models(cfg) { return get(cfg, '/v1/models'); }

  // /v1/models 每条记录中面板已单独映射的字段；其余字段作为「其他字段」原样透出到详情弹窗
  var MODEL_KNOWN_KEYS = {
    id: 1, name: 1, object: 1, created: 1, owned_by: 1,
    credit: 1, credit_history: 1, creditHistory: 1
  };

  /**
   * 透出接口返回的额外字段：自定义网关常加 context_length / description / pricing 等，
   * 属于「有就用」的信息，直接丢弃太可惜。仅保留可安全以文本展示的值——
   * 标量原样保留，对象/数组折叠成 JSON 文本（超过 400 字符不保留，避免详情弹窗被塞爆）
   */
  function pickModelExtras(raw) {
    var extras = null;
    Object.keys(raw).forEach(function (k) {
      if (MODEL_KNOWN_KEYS[k]) return;
      var v = raw[k];
      if (v === null || v === undefined || v === '') return;
      var t = typeof v;
      if (t === 'string' || t === 'number' || t === 'boolean') {
        (extras = extras || {})[k] = v;
      } else if (t === 'object') {
        try {
          var json = JSON.stringify(v);
          if (json && json.length <= 400) (extras = extras || {})[k] = json;
        } catch (e) { /* 循环引用等无法序列化的值直接跳过 */ }
      }
    });
    return extras;
  }

  /**
   * 连接测试：调稳定的 /v1/models
   * 成功返回 { ok:true, consumer, models:[{id, name, object, created, ownedBy, credit, creditHistory, extras}...], modelIds:[id...] }
   * 403 时返回 { ok:true, restricted:true, models:[], modelIds:[] }——Key 有效仅被限制（如超量封禁），
   * 视为登录成功以放行用量查询；模型目录此时拿不到，由调用方回退本地缓存
   * 新后端 Credit 由 by-model 行级下发，models 的 credit/creditHistory 仅作旧后端回退计量用，
   * 仍容错解析（函数旧版无 credit_history 时为空数组，面板回退"总量×当前系数"的平铺算法）
   */
  function testConnection(cfg) {
    return models(cfg).then(
      function (data) {
        var list = (data && data.data) || [];
        var models = list.map(function (m) {
          var hist = [];
          if (Array.isArray(m.credit_history)) {
            m.credit_history.forEach(function (e) {
              if (e && typeof e.from === 'string' && typeof e.credit === 'number') {
                hist.push({ from: e.from, credit: e.credit });
              }
            });
            hist.sort(function (a, b) { return a.from < b.from ? -1 : (a.from > b.from ? 1 : 0); });
          }
          return {
            id: m.id,
            // 展示名：/v1/models 的 name（OpenAI 规范扩展字段）；缺失时留空，由渲染层回退 id
            name: (typeof m.name === 'string') ? m.name.trim() : '',
            // 以下为详情弹窗展示用（OpenAI 兼容字段，缺了就显示「未提供」）
            object: (typeof m.object === 'string') ? m.object : '',
            created: (typeof m.created === 'number') ? m.created : null,
            ownedBy: (typeof m.owned_by === 'string') ? m.owned_by : '',
            credit: (typeof m.credit === 'number') ? m.credit : null,
            creditHistory: hist,
            extras: pickModelExtras(m)
          };
        });
        return {
          ok: true,
          consumer: (data && data.consumer) || '',
          models: models,
          modelIds: models.map(function (m) { return m.id; })
        };
      },
      function (err) {
        if (err && err.code === 'restricted') {
          return { ok: true, restricted: true, consumer: '', models: [], modelIds: [], error: err };
        }
        return { ok: false, error: err };
      }
    );
  }

  window.BRU = window.BRU || {};
  window.BRU.api = {
    get: get,
    summary: summary,
    daily: daily,
    dailyCredit: dailyCredit,
    hourly: hourly,
    hourlyCredit: hourlyCredit,
    byModel: byModel,
    byProvider: byProvider,
    performance: performance,
    models: models,
    testConnection: testConnection,
    TIMEOUT_MS: TIMEOUT_MS
  };
})();
