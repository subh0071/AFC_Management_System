/*
 * AFC Management - public static-host bridge
 * -------------------------------------------
 * The app is written against google.script.run (provided by Google Apps Script
 * only when index.html is served from script.google.com). When the same page is
 * hosted on a normal static host (GitHub Pages, Netlify, Cloudflare Pages...),
 * this shim implements google.script.run on top of the Apps Script web app:
 *
 *   - All calls    -> CORS fetch POST /exec with a text/plain JSON body
 *                     { api, args }. Arguments (including passwords and large
 *                     selfie/document payloads) stay in the request body, not
 *                     in the URL.
 *   - Fallback     -> JSONP <script> GET if the POST cannot be read (older
 *                     backend or a browser/network that blocks the POST).
 *
 * All calls still go to the Apps Script web app (the API URL below). The
 * backend must be deployed with access "Anyone" and include the doGet/doPost
 * `api` bridge from Code.gs.
 *
 * To change the API URL either:
 *   - edit the meta tag <meta name="afc-api-url" content="..."> in index.html,
 *   - set window.AFC_API_URL before this script runs, or
 *   - open the site with ?api=https://script.google.com/macros/s/.../exec
 */
(function (global) {
  'use strict';

  var docs = global.document;
  // Real Apps Script environment: do nothing.
  if (global.google && global.google.script && global.google.script.run) return;
  if (!docs) return;

  var DEFAULT_API_URL = 'https://script.google.com/macros/s/AKfycbytAoVm4mkQh5HDGePMYxRYWChZkFe__C7UmYZgVHU6rwuinr2qXOs992x9eX_Evon6/exec';
  var API_URL = global.AFC_API_URL || DEFAULT_API_URL;

  try {
    var meta = docs.querySelector('meta[name="afc-api-url"]');
    if (meta && meta.getAttribute('content')) API_URL = meta.getAttribute('content').trim();
  } catch (_) { }

  try {
    var override = new URLSearchParams(global.location.search).get('api');
    if (override) API_URL = override;
  } catch (_) { }

  var POST_TIMEOUT_MS = 240000;
  var JSONP_TIMEOUT_MS = 90000;
  var jsonpCounter = 0;

  function toError(info, fallback) {
    var message = info && info.message ? String(info.message) : String(fallback || 'Server call failed.');
    var err = new Error(message);
    err.name = 'ServerError';
    if (info && typeof info === 'object') {
      Object.keys(info).forEach(function (key) {
        if (key === 'message') return;
        try { err[key] = info[key]; } catch (_) { }
      });
    }
    return err;
  }

  function finish(state, ok, value, fnName) {
    if (state.done) return;
    state.done = true;
    try {
      if (ok) {
        if (typeof state.success === 'function') state.success.call(state.userObject, value);
        return;
      }
      var err = value instanceof Error ? value : toError(value, 'Server call failed.');
      if (typeof state.failure === 'function') state.failure.call(state.userObject, err, state.userObject);
      else {
        try { console.warn('[AFC API] ' + fnName + ' failed:', err); } catch (_) { }
      }
    } catch (callbackError) {
      // Expose handler errors without breaking the bridge's own cleanup.
      global.setTimeout(function () { throw callbackError; }, 0);
    }
  }

  function apiUrl(fnName, encodedArgs, cbName) {
    return API_URL + (API_URL.indexOf('?') >= 0 ? '&' : '?') +
      'api=' + encodeURIComponent(fnName) +
      '&args=' + encodedArgs +
      '&callback=' + encodeURIComponent(cbName) +
      '&_=' + Date.now();
  }

  function handlePayload(payload, state, fnName) {
    if (payload && payload.ok) {
      finish(state, true, payload.result, fnName);
    } else {
      finish(state, false, toError(payload && payload.error, 'Server call failed.'), fnName);
    }
  }

  function fetchWithTimeout(url, options, timeoutMs) {
    var controller = typeof global.AbortController !== 'undefined' ? new global.AbortController() : null;
    var timer = null;
    if (controller) {
      timer = global.setTimeout(function () { try { controller.abort(); } catch (_) { } }, timeoutMs);
      options.signal = controller.signal;
    }
    return global.fetch(url, options).then(function (response) {
      if (timer) global.clearTimeout(timer);
      return response.text().then(function (text) {
        return { response: response, text: text };
      });
    }, function (err) {
      if (timer) global.clearTimeout(timer);
      throw err;
    });
  }

  function invokeJsonp(fnName, encodedArgs, state, fetchError) {
    var cbName = '__afcApiCb_' + Date.now() + '_' + (++jsonpCounter) + '_' +
      Math.floor(Math.random() * 1000000);
    var script = docs.createElement('script');
    var timer = null;
    var settled = false;

    function cleanup() {
      if (timer) global.clearTimeout(timer);
      try { delete global[cbName]; } catch (_) { global[cbName] = undefined; }
      try { if (script.parentNode) script.parentNode.removeChild(script); } catch (_) { }
    }

    global[cbName] = function (payload) {
      if (settled) return;
      settled = true;
      cleanup();
      handlePayload(payload, state, fnName);
    };

    script.async = true;
    script.onerror = function () {
      if (settled) return;
      settled = true;
      cleanup();
      var detail = fetchError ? ' (' + fetchError + ')' : '';
      finish(state, false, toError(null,
        'Network error: could not reach the Apps Script API' + detail +
        '. Check your internet connection, disable any content blocker for this site, then refresh and try again.'), fnName);
    };
    script.onload = function () {
      // The callback runs synchronously before onload. If it never ran, the
      // endpoint returned something other than our API response.
      global.setTimeout(function () {
        if (settled) return;
        settled = true;
        cleanup();
        finish(state, false, toError(null,
          'Unexpected response from the Apps Script API. Make sure the web app is deployed with access "Anyone" and the latest Code.gs.'), fnName);
      }, 50);
    };
    timer = global.setTimeout(function () {
      if (settled) return;
      settled = true;
      cleanup();
      finish(state, false, toError(null, 'Request timed out. Please try again.'), fnName);
    }, JSONP_TIMEOUT_MS);

    script.src = apiUrl(fnName, encodedArgs, cbName);
    (docs.head || docs.documentElement).appendChild(script);
  }

  function invokeFetchPost(fnName, argsJson, encodedArgs, state) {
    fetchWithTimeout(API_URL, {
      method: 'POST',
      mode: 'cors',
      credentials: 'omit',
      cache: 'no-store',
      redirect: 'follow',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify({ api: fnName, args: JSON.parse(argsJson), requestId: 'req_' + Date.now() + '_' + Math.random().toString(36).slice(2, 10) })
    }, POST_TIMEOUT_MS).then(function (result) {
      var payload = null;
      try { payload = JSON.parse(result.text); } catch (_) { }
      if (payload && typeof payload.ok === 'boolean') {
        handlePayload(payload, state, fnName);
        return;
      }
      // Unexpected body (for example an older doPost/HTML page): try JSONP GET.
      invokeJsonp(fnName, encodedArgs, state, 'HTTP ' + result.response.status);
    }, function (err) {
      var reason = err && err.name === 'AbortError' ? 'request timed out' : (err && err.message ? err.message : 'fetch failed');
      // Network/CORS failure on POST: try JSONP GET once before giving up.
      invokeJsonp(fnName, encodedArgs, state, reason);
    });
  }

  function invoke(fnName, args, state) {
    var argsJson;
    try {
      argsJson = JSON.stringify(args);
    } catch (_) {
      finish(state, false, toError({ message: 'Could not serialize request arguments.' }), fnName);
      return;
    }
    if (argsJson === undefined) argsJson = '[]';
    var encodedArgs = encodeURIComponent(argsJson);
    if (typeof global.fetch !== 'function') {
      invokeJsonp(fnName, encodedArgs, state, 'fetch unavailable');
      return;
    }
    invokeFetchPost(fnName, argsJson, encodedArgs, state);
  }

  function createRunner() {
    var config = { success: null, failure: null, userObject: undefined };
    var proxy;
    var handlerMethods = {
      withSuccessHandler: function (fn) {
        config.success = typeof fn === 'function' ? fn : null;
        return proxy;
      },
      withFailureHandler: function (fn) {
        config.failure = typeof fn === 'function' ? fn : null;
        return proxy;
      },
      withUserObject: function (obj) {
        config.userObject = obj;
        return proxy;
      }
    };

    proxy = new Proxy({}, {
      get: function (target, prop) {
        if (typeof prop === 'symbol' || prop === 'then' || prop === 'toJSON') return undefined;
        if (Object.prototype.hasOwnProperty.call(handlerMethods, prop)) return handlerMethods[prop];
        return function () {
          var args = Array.prototype.slice.call(arguments);
          // Each call gets its own state copy so reusing a runner cannot mix callbacks.
          var callState = {
            success: config.success,
            failure: config.failure,
            userObject: config.userObject,
            done: false
          };
          invoke(prop, args, callState);
        };
      }
    });
    return proxy;
  }

  global.google = global.google || {};
  if (!global.google.script) global.google.script = {};
  Object.defineProperty(global.google.script, 'run', {
    configurable: true,
    enumerable: true,
    get: function () { return createRunner(); }
  });
})(typeof window !== 'undefined' ? window : this);
