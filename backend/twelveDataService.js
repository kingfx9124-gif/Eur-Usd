/**
 * twelveDataService.js
 * ====================
 * Symbol format kept as-is (XAU/USD) for Twelve Data compatibility.
 *
 * Fixes vs the previous version:
 *  - Requests are now SERIALISED through a queue. The rate limiter used to
 *    compute "time since last request" before any request had updated it, so
 *    two overlapping calls (manual tap + background watcher) both fired
 *    immediately and could blow the 8 requests/minute free-plan limit.
 *  - The time-series cache key now includes outputsize. Before, a cached
 *    100-candle response was handed back to a 1500-candle backtest request.
 *  - API / network failures are thrown (with a message and code) instead of
 *    being swallowed into an empty array, so callers can show the real reason
 *    (out of credits, bad key, ...) instead of a vague "not enough data".
 *  - timezone=UTC is requested explicitly, so candle times are unambiguous.
 */

const axios = require('axios');
const API_BASE = 'https://api.twelvedata.com';

class TwelveDataService {
  constructor(apiKey) {
    this.apiKey = apiKey;
    this.lastPrices = new Map();
    this.requestCount = 0;
    this.lastRequestTime = 0;
    // Free plan = 8 requests/minute. 60000ms / 8 = 7500ms minimum spacing.
    // Add a safety margin so we never sit right on the edge of the limit.
    this.minDelayMs = 8000;
    this.cache = new Map();
    // Short-lived cache so back-to-back calls reuse data instead of firing
    // new requests. (The server layers its own, longer candle cache on top.)
    this.cacheTTL = 45000;
    this.queue = Promise.resolve();

    this.creditStats = {
      used: 0,
      remaining: 0,
      total: 0,
      lastUpdated: null,
      plan: 'Unknown',
      requestsThisMinute: 0,
      minuteResetAt: null
    };
  }

  // Run `fn` after every previously queued request has finished and the
  // minimum spacing has elapsed. Errors propagate to the caller but never
  // break the queue for the next one.
  _enqueue(fn) {
    const run = this.queue.then(() => this._spaced(fn));
    this.queue = run.catch(() => {});
    return run;
  }

  async _spaced(fn) {
    const wait = this.minDelayMs - (Date.now() - this.lastRequestTime);
    if (wait > 0) await new Promise(r => setTimeout(r, wait));
    return this._execute(fn, 3);
  }

  async _execute(fn, retriesLeft) {
    this.lastRequestTime = Date.now();
    this.requestCount++;
    try {
      const response = await fn();

      if (response && response.headers) {
        const used = response.headers['api-credits-used'];
        const left = response.headers['api-credits-left'];
        if (used !== undefined && left !== undefined) {
          this.creditStats.used = parseInt(used) || 0;
          this.creditStats.remaining = parseInt(left) || 0;
          this.creditStats.total = this.creditStats.used + this.creditStats.remaining;
          this.creditStats.lastUpdated = new Date().toISOString();
        }
      }

      const now = new Date();
      if (!this.creditStats.minuteResetAt || now >= new Date(this.creditStats.minuteResetAt)) {
        this.creditStats.requestsThisMinute = 0;
        const nextMinute = new Date(now);
        nextMinute.setSeconds(0, 0);
        nextMinute.setMinutes(nextMinute.getMinutes() + 1);
        this.creditStats.minuteResetAt = nextMinute.toISOString();
      }
      this.creditStats.requestsThisMinute++;

      // Twelve Data reports per-minute throttling as a 200 with status:error code 429.
      if (response && response.data && response.data.status === 'error' && Number(response.data.code) === 429 && retriesLeft > 0) {
        return this._retryAfterWait(fn, retriesLeft, '429 in body');
      }
      return response;
    } catch (err) {
      if (err.response && err.response.status === 429 && retriesLeft > 0) {
        return this._retryAfterWait(fn, retriesLeft, '429');
      }
      throw err;
    }
  }

  async _retryAfterWait(fn, retriesLeft, why) {
    const waitMs = Math.max(this.minDelayMs, 15000);
    console.warn(`[TwelveData] ${why} rate limited — waiting ${waitMs}ms before retry (${retriesLeft} retries left)`);
    await new Promise(r => setTimeout(r, waitMs));
    return this._execute(fn, retriesLeft - 1);
  }

  formatSymbol(symbol) { return symbol; }

  getCacheKey(symbol, type) { return `${symbol}_${type}`; }

  getCached(symbol, type) {
    const cached = this.cache.get(this.getCacheKey(symbol, type));
    if (cached && Date.now() - cached.timestamp < this.cacheTTL) return cached.data;
    return null;
  }

  setCache(symbol, type, data) {
    this.cache.set(this.getCacheKey(symbol, type), { data, timestamp: Date.now() });
  }

  getCreditStats() { return { ...this.creditStats }; }

  /**
   * Candles, NEWEST FIRST. Throws on API/network failure.
   */
  async getTimeSeries(symbol, interval = '5min', outputsize = 100) {
    const cacheType = `ohlcv_${interval}_${outputsize}`;
    const cached = this.getCached(symbol, cacheType);
    if (cached) return cached;

    const response = await this._enqueue(() => {
      console.log(`[TwelveData] Request #${this.requestCount} - time_series for ${symbol} (${interval} x${outputsize})`);
      return axios.get(`${API_BASE}/time_series`, {
        params: {
          symbol: this.formatSymbol(symbol),
          interval,
          outputsize,
          timezone: 'UTC',
          apikey: this.apiKey,
          format: 'JSON'
        },
        timeout: 20000
      });
    });

    if (response.data.status === 'error') {
      const err = new Error(response.data.message || 'Twelve Data returned an error');
      err.code = response.data.code || 0;
      console.error(`[TwelveData] time_series ERROR for ${symbol}: [${err.code}] ${err.message}`);
      throw err;
    }

    const values = response.data.values || [];
    this.setCache(symbol, cacheType, values);
    return values;
  }

  /**
   * Latest quote. Returns { price, ... } or { error: true, message, code }.
   */
  async getQuote(symbol) {
    const cached = this.getCached(symbol, 'quote');
    if (cached) return cached;

    try {
      const response = await this._enqueue(() => {
        console.log(`[TwelveData] Request #${this.requestCount} - quote for ${symbol}`);
        return axios.get(`${API_BASE}/quote`, {
          params: { symbol: this.formatSymbol(symbol), apikey: this.apiKey, format: 'JSON' },
          timeout: 10000
        });
      });

      if (response.data.status === 'error') {
        const msg = response.data.message || 'Unknown error';
        const code = response.data.code || 0;
        console.error(`[TwelveData] quote ERROR for ${symbol}: [${code}] ${msg}`);
        return { error: true, message: msg, code, symbol: this.formatSymbol(symbol) };
      }

      const quote = {
        price: parseFloat(response.data.close || response.data.price || 0),
        change: parseFloat(response.data.change || 0),
        changePercent: parseFloat(response.data.percent_change || 0),
        volume: parseInt(response.data.volume || 0),
        high: parseFloat(response.data.high || 0),
        low: parseFloat(response.data.low || 0),
        open: parseFloat(response.data.open || 0),
        timestamp: new Date().toISOString()
      };

      if (!quote.price || quote.price === 0) {
        return { error: true, message: 'Invalid price data (zero or null)', code: 0, symbol: this.formatSymbol(symbol) };
      }

      this.lastPrices.set(symbol, quote);
      this.setCache(symbol, 'quote', quote);
      console.log(`[TwelveData] quote OK for ${symbol}: ${quote.price}`);
      return quote;
    } catch (err) {
      const status = err.response?.status;
      console.error(`[TwelveData] quote exception for ${symbol}: [${status || 'NET'}] ${err.message}`);
      return {
        error: true,
        message: err.message,
        code: status || 0,
        networkError: !err.response,
        symbol: this.formatSymbol(symbol)
      };
    }
  }

  async validateApiKey() {
    try {
      const response = await this._enqueue(() => axios.get(`${API_BASE}/quote`, {
        params: { symbol: 'XAU/USD', apikey: this.apiKey, format: 'JSON' },
        timeout: 10000
      }));
      if (response.data.status === 'error') return { valid: false, message: response.data.message };
      return { valid: true, message: 'API key is valid' };
    } catch (err) {
      return { valid: false, message: err.message };
    }
  }
}

module.exports = TwelveDataService;
