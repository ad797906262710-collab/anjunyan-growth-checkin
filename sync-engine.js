/**
 * 安隽言一家 · 双手机实时云同步引擎 (v5)
 * 主路径：腾讯云开发 CloudBase PostgreSQL (app.rdb) + Realtime / 2.5s 前台智能轻轮询双模
 * 兼容路径：腾讯云开发文档型数据库 (app.database) + 单连接 .watch()
 * 暴露全局 window.FamilyCloudSync，同时支持 Node.js CommonJS module.exports
 */
(function (root, factory) {
  var api = factory(root);
  if (typeof module === 'object' && module.exports) {
    module.exports = api;
  }
  if (root && typeof root === 'object') {
    root.FamilyCloudSync = api;
  }
})(typeof window !== 'undefined' ? window : globalThis, function (globalScope) {
  'use strict';

  /* =========================================================
     1. 常量与存储键
     ========================================================= */
  var CONFIG_KEY = 'anjunyan-cloudbase-config-v5';
  var QUEUE_KEY = 'anjunyan-cloud-queue-v5';
  var META_KEY = 'anjunyan-cloud-meta-v5';
  var SDK_CDN_URL = 'https://static.cloudbase.net/cloudbase-js-sdk/3.11.3/cloudbase.full.js';
  var SDK_LOAD_TIMEOUT_MS = 12000;
  var PUSH_DEBOUNCE_MS = 240;
  var SMART_POLL_INTERVAL_MS = 2500;
  var REALTIME_FALLBACK_TIMEOUT_MS = 2500;
  var INLINE_VOICE_MAX_BYTES = 1572864; /* 1.5MB：≤1.5MB 优先直存 PostgreSQL family_sync (slot='voices')，零 COS / 零 CORS */

  var MEMBER_IDS = ['kid', 'dad', 'mom'];
  var SEAT_IDS = ['kid', 'dad', 'mom', 'family'];
  var DEFAULT_FAMILY_TITLE = '安隽言一家的星光手账';
  var DEFAULT_NAMES = { kid: '安隽言', dad: '爸爸', mom: '妈妈' };

  var DOC_IDS = {
    meta: 'doc_family_meta',
    member_kid: 'doc_member_kid',
    member_dad: 'doc_member_dad',
    member_mom: 'doc_member_mom',
    voices: 'doc_voices'
  };

  var ALL_DATA_SLOTS = ['meta', 'member_kid', 'member_dad', 'member_mom'];

  /* =========================================================
     2. 工具函数与安全本地存储
     ========================================================= */
  var memoryStorage = {};

  function safeStorageGet(key) {
    try {
      if (globalScope && globalScope.localStorage) {
        return globalScope.localStorage.getItem(key);
      }
    } catch (e) {}
    return Object.prototype.hasOwnProperty.call(memoryStorage, key) ? memoryStorage[key] : null;
  }

  function safeStorageSet(key, val) {
    try {
      if (globalScope && globalScope.localStorage) {
        globalScope.localStorage.setItem(key, val);
        return true;
      }
    } catch (e) {}
    memoryStorage[key] = String(val);
    return false;
  }

  function safeStorageRemove(key) {
    try {
      if (globalScope && globalScope.localStorage) {
        globalScope.localStorage.removeItem(key);
      }
    } catch (e) {}
    delete memoryStorage[key];
  }

  function nowMs() {
    return Date.now();
  }

  function parseTimeMs(v) {
    if (typeof v === 'number' && Number.isFinite(v)) return v;
    if (typeof v === 'string' && v) {
      var parsed = Date.parse(v);
      if (Number.isFinite(parsed)) return parsed;
    }
    return 0;
  }

  function genDeviceId() {
    var rnd = '';
    try {
      if (globalScope && globalScope.crypto && typeof globalScope.crypto.getRandomValues === 'function') {
        var bytes = new Uint8Array(6);
        globalScope.crypto.getRandomValues(bytes);
        for (var i = 0; i < bytes.length; i++) {
          rnd += bytes[i].toString(16).padStart(2, '0');
        }
      }
    } catch (e) {}
    if (!rnd) {
      rnd = Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4);
    }
    return 'dev_' + rnd;
  }

  function deepClone(obj) {
    if (obj === null || typeof obj !== 'object') return obj;
    try {
      return JSON.parse(JSON.stringify(obj));
    } catch (e) {
      return obj;
    }
  }

  function stableStringify(obj) {
    if (obj === null || typeof obj !== 'object') return JSON.stringify(obj);
    if (Array.isArray(obj)) {
      return '[' + obj.map(stableStringify).join(',') + ']';
    }
    var keys = Object.keys(obj).sort();
    var parts = [];
    for (var i = 0; i < keys.length; i++) {
      var k = keys[i];
      if (typeof obj[k] === 'undefined') continue;
      parts.push(JSON.stringify(k) + ':' + stableStringify(obj[k]));
    }
    return '{' + parts.join(',') + '}';
  }

  function utf8ToBytes(str) {
    if (typeof TextEncoder !== 'undefined') {
      return new TextEncoder().encode(str);
    }
    var utf8 = unescape(encodeURIComponent(str));
    var out = new Uint8Array(utf8.length);
    for (var i = 0; i < utf8.length; i++) out[i] = utf8.charCodeAt(i);
    return out;
  }

  function bytesToUtf8(bytes) {
    if (typeof TextDecoder !== 'undefined') {
      return new TextDecoder('utf-8').decode(bytes);
    }
    var bin = '';
    for (var i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    return decodeURIComponent(escape(bin));
  }

  function base64UrlEncode(str) {
    var bytes = utf8ToBytes(str);
    var b64;
    if (typeof Buffer !== 'undefined' && typeof btoa !== 'function') {
      b64 = Buffer.from(bytes).toString('base64');
    } else {
      var bin = '';
      for (var i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
      b64 = btoa(bin);
    }
    return b64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
  }

  function base64UrlDecode(b64url) {
    var b64 = String(b64url || '').replace(/-/g, '+').replace(/_/g, '/');
    while (b64.length % 4 !== 0) b64 += '=';
    var bytes;
    if (typeof Buffer !== 'undefined' && typeof atob !== 'function') {
      bytes = new Uint8Array(Buffer.from(b64, 'base64'));
    } else {
      var bin = atob(b64);
      bytes = new Uint8Array(bin.length);
      for (var i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    }
    return bytesToUtf8(bytes);
  }

  function isOnlineNow() {
    if (globalScope && globalScope.navigator && typeof globalScope.navigator.onLine === 'boolean') {
      return globalScope.navigator.onLine;
    }
    return true;
  }

  function isPageVisibleNow() {
    if (globalScope && globalScope.document && typeof globalScope.document.visibilityState === 'string') {
      return globalScope.document.visibilityState === 'visible';
    }
    return true;
  }

  function sanitizeTableName(name) {
    var raw = String(name || 'family_sync').trim();
    if (/^[a-zA-Z_][a-zA-Z0-9_]{0,62}$/.test(raw)) return raw;
    return 'family_sync';
  }

  /* =========================================================
     3. 配置、队列与本地同步元数据
     ========================================================= */
  var DEFAULT_CONFIG = {
    envId: 'anjunyan-family-d8f7rc7ld970932f',
    region: 'ap-shanghai',
    accessKey: 'eyJhbGciOiJSUzI1NiIsImtpZCI6Ijg5NjRkZTlmLWRlYWMtNDIwZS1hOTM4LWEwMGY1NGFjMzJiMSJ9.eyJpc3MiOiJodHRwczovL2FuanVueWFuLWZhbWlseS1kOGY3cmM3bGQ5NzA5MzJmLmFwLXNoYW5naGFpLnRjYi1hcGkudGVuY2VudGNsb3VkYXBpLmNvbSIsInN1YiI6ImFub24iLCJhdWQiOiJhbmp1bnlhbi1mYW1pbHktZDhmN3JjN2xkOTcwOTMyZiIsImV4cCI6NDEwMDY5NjY4NiwiaWF0IjoxNzk3MDEzNDg2LCJub25jZSI6IjIzdzVfZGpYUlBxZkFLM2pfMy1CalEiLCJhdF9oYXNoIjoiMjN3NV9kalhSUHFmQUszal8zLUJqUSIsIm5hbWUiOiJBbm9ueW1vdXMiLCJzY29wZSI6ImFub255bW91cyIsInByb2plY3RfaWQiOiJhbmp1bnlhbi1mYW1pbHktZDhmN3JjN2xkOTcwOTMyZiIsIm1ldGEiOnsicGxhdGZvcm0iOiJQdWJsaXNoYWJsZUtleSJ9LCJyb2xlIjoiYW5vbiIsImlzX2Fub255bW91cyI6dHJ1ZSwiYXBwX21ldGFkYXRhIjp7InByb3ZpZGVyIjoiYW5vbnltb3VzIiwicHJvdmlkZXJzIjpbImFub255bW91cyJdfSwidXNlcl9tZXRhZGF0YSI6eyJuYW1lIjoiQW5vbnltb3VzIn0sInVzZXJfdHlwZSI6IiIsImNsaWVudF90eXBlIjoiY2xpZW50X3VzZXIiLCJpc19zeXN0ZW1fYWRtaW4iOmZhbHNlfQ.RS2g-9fabRJxCnVUEtAwLnbPzvc-kDNfAxNjxb6CCoaoGS6qd_CS1qvW9JCgK-id40yRGtiT2F2VQfuxHw7j6hLtQ2vwEKqiKGrQkmnnFeKGu80LL1rn-gwr0-PYS-kbv3LtMeVpQHM1CP1s5AJWNNL4rjhAEY5iMg7s_IGPzVk-u6snkfz0YPX8siHHDpPV6KMmm5tOw6N6taC-_SwL8VRpp6gSBVOyuwgzLgWHNUPLC7wBcGUEsNLDo7FndjWEo6UyfVfsm4d6mht-tiNAZEC5Jm04UEgR_JveyStMGvLCoTxzGqFSz9r4n_W8JAp5_sKFTG9esy_cnX3t-BdIEg',
    collection: 'family_sync',
    username: 'anjunyan',
    voiceSync: true
  };

  function defaultConfig() {
    return {
      envId: DEFAULT_CONFIG.envId,
      region: DEFAULT_CONFIG.region,
      accessKey: DEFAULT_CONFIG.accessKey,
      collection: DEFAULT_CONFIG.collection,
      username: DEFAULT_CONFIG.username,
      voiceSync: DEFAULT_CONFIG.voiceSync,
      deviceId: genDeviceId(),
      deviceLabel: '家庭手机',
      enabled: false
    };
  }

  function sanitizeConfig(raw, fallbackDeviceId) {
    var base = defaultConfig();
    if (fallbackDeviceId) base.deviceId = fallbackDeviceId;
    if (!raw || typeof raw !== 'object') return base;
    var envId = typeof raw.envId === 'string' ? raw.envId.trim() : base.envId;
    var accessKey = typeof raw.accessKey === 'string' ? raw.accessKey.trim() : base.accessKey;
    if (!accessKey && envId === DEFAULT_CONFIG.envId) {
      accessKey = DEFAULT_CONFIG.accessKey;
    }
    return {
      envId: envId,
      region: (typeof raw.region === 'string' && raw.region.trim()) ? raw.region.trim() : DEFAULT_CONFIG.region,
      accessKey: accessKey,
      collection: sanitizeTableName(raw.collection || DEFAULT_CONFIG.collection),
      username: typeof raw.username === 'string' ? raw.username.trim() : base.username,
      voiceSync: raw.voiceSync !== false,
      deviceId: (typeof raw.deviceId === 'string' && raw.deviceId.trim()) ? raw.deviceId.trim() : base.deviceId,
      deviceLabel: (typeof raw.deviceLabel === 'string' && raw.deviceLabel.trim()) ? raw.deviceLabel.trim().slice(0, 24) : '家庭手机',
      enabled: Boolean(raw.enabled)
    };
  }

  function loadConfig() {
    var raw = safeStorageGet(CONFIG_KEY);
    if (!raw) {
      var fresh = defaultConfig();
      saveConfig(fresh);
      return fresh;
    }
    try {
      var parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !parsed.enabled && !String(parsed.envId || '').trim()) {
        parsed.envId = DEFAULT_CONFIG.envId;
        parsed.region = parsed.region || DEFAULT_CONFIG.region;
        parsed.accessKey = parsed.accessKey || DEFAULT_CONFIG.accessKey;
        parsed.collection = parsed.collection || DEFAULT_CONFIG.collection;
        parsed.username = parsed.username || DEFAULT_CONFIG.username;
      }
      return sanitizeConfig(parsed);
    } catch (e) {
      return defaultConfig();
    }
  }

  function saveConfig(cfg) {
    /* 安全铁律：绝对只白名单持久化非敏感字段，绝不写入密码 */
    var clean = sanitizeConfig(cfg);
    safeStorageSet(CONFIG_KEY, JSON.stringify(clean));
    return clean;
  }

  function emptyMemberMeta() {
    return {
      nameUpdatedAt: 0,
      pinnedWishUpdatedAt: 0,
      cellClocks: {},
      historyTombstones: {},
      voucherTombstones: {},
      taskTombstones: {},
      wishTombstones: {},
      taskClocks: {},
      wishClocks: {},
      resetAt: 0
    };
  }

  function emptySyncMeta() {
    return {
      familyTitleUpdatedAt: 0,
      kudosTombstones: {},
      coopWishTombstones: {},
      coopWishClocks: {},
      familyResetAt: 0,
      members: {
        kid: emptyMemberMeta(),
        dad: emptyMemberMeta(),
        mom: emptyMemberMeta()
      },
      voices: {
        kid: null,
        dad: null,
        mom: null
      }
    };
  }

  function normalizeSyncMeta(raw) {
    var base = emptySyncMeta();
    if (!raw || typeof raw !== 'object') return base;
    base.familyTitleUpdatedAt = Number(raw.familyTitleUpdatedAt) || 0;
    base.kudosTombstones = (raw.kudosTombstones && typeof raw.kudosTombstones === 'object') ? deepClone(raw.kudosTombstones) : {};
    base.coopWishTombstones = (raw.coopWishTombstones && typeof raw.coopWishTombstones === 'object') ? deepClone(raw.coopWishTombstones) : {};
    base.coopWishClocks = (raw.coopWishClocks && typeof raw.coopWishClocks === 'object') ? deepClone(raw.coopWishClocks) : {};
    base.familyResetAt = Number(raw.familyResetAt) || 0;
    for (var i = 0; i < MEMBER_IDS.length; i++) {
      var role = MEMBER_IDS[i];
      var src = raw.members && raw.members[role];
      if (src && typeof src === 'object') {
        base.members[role] = {
          nameUpdatedAt: Number(src.nameUpdatedAt) || 0,
          pinnedWishUpdatedAt: Number(src.pinnedWishUpdatedAt) || 0,
          cellClocks: (src.cellClocks && typeof src.cellClocks === 'object') ? deepClone(src.cellClocks) : {},
          historyTombstones: (src.historyTombstones && typeof src.historyTombstones === 'object') ? deepClone(src.historyTombstones) : {},
          voucherTombstones: (src.voucherTombstones && typeof src.voucherTombstones === 'object') ? deepClone(src.voucherTombstones) : {},
          taskTombstones: (src.taskTombstones && typeof src.taskTombstones === 'object') ? deepClone(src.taskTombstones) : {},
          wishTombstones: (src.wishTombstones && typeof src.wishTombstones === 'object') ? deepClone(src.wishTombstones) : {},
          taskClocks: (src.taskClocks && typeof src.taskClocks === 'object') ? deepClone(src.taskClocks) : {},
          wishClocks: (src.wishClocks && typeof src.wishClocks === 'object') ? deepClone(src.wishClocks) : {},
          resetAt: Number(src.resetAt) || 0
        };
      }
    }
    if (raw.voices && typeof raw.voices === 'object') {
      for (var j = 0; j < MEMBER_IDS.length; j++) {
        var vr = MEMBER_IDS[j];
        if (raw.voices[vr] && typeof raw.voices[vr] === 'object') {
          base.voices[vr] = deepClone(raw.voices[vr]);
        }
      }
    }
    return base;
  }

  function loadPersistedMeta() {
    var raw = safeStorageGet(META_KEY);
    if (!raw) return emptySyncMeta();
    try {
      return normalizeSyncMeta(JSON.parse(raw));
    } catch (e) {
      return emptySyncMeta();
    }
  }

  function savePersistedMeta(meta) {
    safeStorageSet(META_KEY, JSON.stringify(normalizeSyncMeta(meta)));
  }

  function loadDirtyQueue() {
    var raw = safeStorageGet(QUEUE_KEY);
    if (!raw) return { dirtySlots: {}, updatedAt: 0 };
    try {
      var parsed = JSON.parse(raw);
      return {
        dirtySlots: (parsed && parsed.dirtySlots && typeof parsed.dirtySlots === 'object') ? parsed.dirtySlots : {},
        updatedAt: Number(parsed && parsed.updatedAt) || 0
      };
    } catch (e) {
      return { dirtySlots: {}, updatedAt: 0 };
    }
  }

  function saveDirtyQueue(q) {
    safeStorageSet(QUEUE_KEY, JSON.stringify({
      dirtySlots: q.dirtySlots || {},
      updatedAt: q.updatedAt || nowMs()
    }));
  }

  function ensureStateSyncMeta(state) {
    if (!state || typeof state !== 'object') return emptySyncMeta();
    if (!state._sync || typeof state._sync !== 'object') {
      state._sync = emptySyncMeta();
    } else {
      state._sync = normalizeSyncMeta(state._sync);
    }
    return state._sync;
  }

  /* =========================================================
     4. PostgreSQL 一键建表与 RLS SQL 生成器 (getSetupSql)
     ========================================================= */
  function getSetupSql(tableName) {
    var tbl = sanitizeTableName(tableName || 'family_sync');
    return [
      '-- 安隽言一家 · 双手机实时云同步 PostgreSQL 建表与行级安全策略 (RLS)',
      '-- 请在腾讯云开发控制台 → PostgreSQL 数据库 → SQL 编辑器中直接粘贴并执行',
      '',
      'CREATE TABLE IF NOT EXISTS public.' + tbl + ' (',
      '  slot TEXT PRIMARY KEY,',
      '  owner_uid TEXT NOT NULL DEFAULT (auth.uid())::text,',
      "  payload JSONB NOT NULL DEFAULT '{}'::jsonb,",
      '  updated_at BIGINT NOT NULL DEFAULT 0,',
      "  updated_by TEXT NOT NULL DEFAULT ''",
      ');',
      '',
      'CREATE INDEX IF NOT EXISTS idx_' + tbl + '_owner_updated',
      '  ON public.' + tbl + ' (owner_uid, updated_at DESC);',
      '',
      '-- 仅授权已登录的家庭账号读写，拒绝匿名访问',
      'GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.' + tbl + ' TO authenticated;',
      '',
      '-- 启用行级安全策略（RLS）：仅创建者本人（同一家庭账号）可读写',
      'ALTER TABLE public.' + tbl + ' ENABLE ROW LEVEL SECURITY;',
      '',
      'DROP POLICY IF EXISTS "' + tbl + '_owner_select" ON public.' + tbl + ';',
      'CREATE POLICY "' + tbl + '_owner_select"',
      '  ON public.' + tbl,
      '  FOR SELECT',
      '  TO authenticated',
      '  USING (owner_uid = (auth.uid())::text);',
      '',
      'DROP POLICY IF EXISTS "' + tbl + '_owner_insert" ON public.' + tbl + ';',
      'CREATE POLICY "' + tbl + '_owner_insert"',
      '  ON public.' + tbl,
      '  FOR INSERT',
      '  TO authenticated',
      '  WITH CHECK (owner_uid = (auth.uid())::text);',
      '',
      'DROP POLICY IF EXISTS "' + tbl + '_owner_update" ON public.' + tbl + ';',
      'CREATE POLICY "' + tbl + '_owner_update"',
      '  ON public.' + tbl,
      '  FOR UPDATE',
      '  TO authenticated',
      '  USING (owner_uid = (auth.uid())::text)',
      '  WITH CHECK (owner_uid = (auth.uid())::text);',
      '',
      'DROP POLICY IF EXISTS "' + tbl + '_owner_delete" ON public.' + tbl + ';',
      'CREATE POLICY "' + tbl + '_owner_delete"',
      '  ON public.' + tbl,
      '  FOR DELETE',
      '  TO authenticated',
      '  USING (owner_uid = (auth.uid())::text);'
    ].join('\n');
  }

  /* =========================================================
     5. 确定性防冲突合并算法 (mergeStates)
     ========================================================= */
  function mergeMaxMap(a, b) {
    var out = {};
    if (a && typeof a === 'object') {
      var ka = Object.keys(a);
      for (var i = 0; i < ka.length; i++) {
        var tsA = Number(a[ka[i]]) || 0;
        if (tsA > 0) out[ka[i]] = tsA;
      }
    }
    if (b && typeof b === 'object') {
      var kb = Object.keys(b);
      for (var j = 0; j < kb.length; j++) {
        var k = kb[j];
        var tsB = Number(b[k]) || 0;
        if (tsB > (out[k] || 0)) out[k] = tsB;
      }
    }
    return out;
  }

  function mergeCellClocks(localClocks, remoteClocks, resetAt) {
    var out = {};
    var keys = {};
    var k;
    if (localClocks && typeof localClocks === 'object') {
      for (k in localClocks) if (Object.prototype.hasOwnProperty.call(localClocks, k)) keys[k] = true;
    }
    if (remoteClocks && typeof remoteClocks === 'object') {
      for (k in remoteClocks) if (Object.prototype.hasOwnProperty.call(remoteClocks, k)) keys[k] = true;
    }
    var allKeys = Object.keys(keys);
    for (var i = 0; i < allKeys.length; i++) {
      var key = allKeys[i];
      var cA = localClocks && localClocks[key];
      var cB = remoteClocks && remoteClocks[key];
      var winner = null;
      if (cA && !cB) {
        winner = cA;
      } else if (!cA && cB) {
        winner = cB;
      } else if (cA && cB) {
        var tsA = Number(cA.ts) || 0;
        var tsB = Number(cB.ts) || 0;
        if (tsA > tsB) {
          winner = cA;
        } else if (tsB > tsA) {
          winner = cB;
        } else {
          var byA = String(cA.by || '');
          var byB = String(cB.by || '');
          if (byA > byB) winner = cA;
          else if (byB > byA) winner = cB;
          else winner = cA.checked ? cA : cB;
        }
      }
      if (winner && (Number(winner.ts) || 0) >= (resetAt || 0)) {
        out[key] = {
          checked: Boolean(winner.checked),
          ts: Number(winner.ts) || 0,
          by: String(winner.by || '')
        };
      }
    }
    return out;
  }

  function mergeVersionedList(localList, remoteList, localClocks, remoteClocks, tombstones, localDocTs, remoteDocTs, options) {
    var opts = options || {};
    var mergedClocks = mergeMaxMap(localClocks, remoteClocks);
    var localArr = Array.isArray(localList) ? localList : [];
    var remoteArr = Array.isArray(remoteList) ? remoteList : [];

    var localMap = {};
    var remoteMap = {};
    var order = [];
    var seen = {};

    for (var i = 0; i < localArr.length; i++) {
      var itemL = localArr[i];
      if (!itemL || typeof itemL.id !== 'string') continue;
      localMap[itemL.id] = itemL;
      if (!seen[itemL.id]) {
        seen[itemL.id] = true;
        order.push(itemL.id);
      }
    }
    for (var j = 0; j < remoteArr.length; j++) {
      var itemR = remoteArr[j];
      if (!itemR || typeof itemR.id !== 'string') continue;
      remoteMap[itemR.id] = itemR;
      if (!seen[itemR.id]) {
        seen[itemR.id] = true;
        order.push(itemR.id);
      }
    }

    var result = [];
    for (var idx = 0; idx < order.length; idx++) {
      var id = order[idx];
      var L = localMap[id];
      var R = remoteMap[id];
      var tsL = L ? (Number(L.updatedAt) || Number(localClocks && localClocks[id]) || 0) : 0;
      var tsR = R ? (Number(R.updatedAt) || Number(remoteClocks && remoteClocks[id]) || 0) : 0;
      var maxTs = Math.max(tsL, tsR);
      var tombTs = Number(tombstones && tombstones[id]) || 0;

      if (tombTs > 0 && tombTs >= maxTs) {
        continue;
      }

      var chosen;
      if (L && !R) {
        chosen = deepClone(L);
      } else if (!L && R) {
        chosen = deepClone(R);
      } else {
        var effL = tsL || Number(localDocTs) || 0;
        var effR = tsR || Number(remoteDocTs) || 0;
        chosen = effR > effL ? deepClone(R) : deepClone(L);
        if (opts.monotonicAchievedAt) {
          var resetAt = Number(opts.resetAt) || 0;
          var aL = L.achievedAt && parseTimeMs(L.achievedAt) >= resetAt ? L.achievedAt : null;
          var aR = R.achievedAt && parseTimeMs(R.achievedAt) >= resetAt ? R.achievedAt : null;
          if (aL && aR) {
            chosen.achievedAt = parseTimeMs(aL) <= parseTimeMs(aR) ? aL : aR;
          } else {
            chosen.achievedAt = aL || aR || null;
          }
        }
      }

      if (opts.monotonicAchievedAt && opts.resetAt && chosen.achievedAt && parseTimeMs(chosen.achievedAt) < opts.resetAt) {
        chosen.achievedAt = null;
      }

      if (maxTs > 0) {
        mergedClocks[id] = maxTs;
      }
      result.push(chosen);
    }

    return { items: result, clocks: mergedClocks };
  }

  function calcHistoryTotals(history, vouchers, voucherTombstones) {
    var list = Array.isArray(history) ? history : [];
    var undoneSet = {};
    for (var i = 0; i < list.length; i++) {
      var item = list[i];
      if (!item) continue;
      if (item.undone && item.id) undoneSet[item.id] = true;
      if (item.type === 'undo' && item.targetId) undoneSet[item.targetId] = true;
    }
    var points = 0;
    var grossEarn = 0;
    var deductTotal = 0;
    var redeemTotal = 0;
    var seenRedeemLogIds = {};
    var seenRedeemVoucherIds = {};
    var undoneRedeemLogIds = {};
    var undoneRedeemVoucherIds = {};

    for (var j = 0; j < list.length; j++) {
      var h = list[j];
      if (!h || !Number.isFinite(Number(h.delta))) continue;
      if (h.type === 'undo') continue;
      var isUndone = Boolean(h.undone || (h.id && undoneSet[h.id]));
      if (isUndone) {
        if (h.type === 'redeem') {
          if (h.id) undoneRedeemLogIds[h.id] = true;
          if (h.voucherId) undoneRedeemVoucherIds[h.voucherId] = true;
        }
        continue;
      }
      var delta = Number(h.delta);
      points += delta;
      if (h.type === 'redeem') {
        redeemTotal += Math.abs(delta);
        if (h.id) seenRedeemLogIds[h.id] = true;
        if (h.voucherId) seenRedeemVoucherIds[h.voucherId] = true;
      } else if (delta > 0) {
        grossEarn += delta;
      } else if (delta < 0) {
        deductTotal += Math.abs(delta);
      }
    }

    if (Array.isArray(vouchers)) {
      for (var k = 0; k < vouchers.length; k++) {
        var v = vouchers[k];
        if (!v || typeof v !== 'object') continue;
        if (voucherTombstones && v.id && voucherTombstones[v.id]) continue;
        if (v.id && (seenRedeemVoucherIds[v.id] || undoneRedeemVoucherIds[v.id])) continue;
        if (v.logId && (seenRedeemLogIds[v.logId] || undoneRedeemLogIds[v.logId])) continue;
        var cost = Number(v.cost);
        if (Number.isFinite(cost) && cost > 0) {
          redeemTotal += cost;
        }
      }
    }

    var totalEarned = grossEarn - deductTotal;
    return {
      points: points,
      totalEarned: totalEarned,
      grossEarn: grossEarn,
      deductTotal: deductTotal,
      redeemTotal: redeemTotal
    };
  }

  function calibrateTotalEarned(points, history, vouchers, voucherTombstones) {
    var safePts = Math.max(0, Math.round(Number(points) || 0));
    var totals = calcHistoryTotals(history, vouchers, voucherTombstones);
    var effective = Math.max(0, Math.round(safePts + totals.redeemTotal));
    if (totals.points < 0 && safePts === 0 && totals.grossEarn > 0) {
      effective = Math.max(0, Math.min(effective, Math.round(totals.totalEarned)));
    }
    return effective;
  }

  function indexRemoteDocs(remoteDocs) {
    var map = { meta: null, kid: null, dad: null, mom: null, voices: null };
    if (!remoteDocs) return map;

    var list = [];
    if (Array.isArray(remoteDocs)) {
      list = remoteDocs;
    } else if (typeof remoteDocs === 'object') {
      if (remoteDocs.meta || remoteDocs.doc_family_meta) list.push(remoteDocs.meta || remoteDocs.doc_family_meta);
      if (remoteDocs.kid || remoteDocs.member_kid || remoteDocs.doc_member_kid) list.push(remoteDocs.kid || remoteDocs.member_kid || remoteDocs.doc_member_kid);
      if (remoteDocs.dad || remoteDocs.member_dad || remoteDocs.doc_member_dad) list.push(remoteDocs.dad || remoteDocs.member_dad || remoteDocs.doc_member_dad);
      if (remoteDocs.mom || remoteDocs.member_mom || remoteDocs.doc_member_mom) list.push(remoteDocs.mom || remoteDocs.member_mom || remoteDocs.doc_member_mom);
      if (remoteDocs.voices || remoteDocs.doc_voices) list.push(remoteDocs.voices || remoteDocs.doc_voices);
    }

    for (var i = 0; i < list.length; i++) {
      var doc = list[i];
      if (!doc || typeof doc !== 'object') continue;
      /* 同时兼容直接传 PostgreSQL 行 { slot, payload, updated_at, updated_by } */
      if (doc.slot && doc.payload && typeof doc.payload === 'object' && !doc.member && !doc.kudosWall && !doc.voices) {
        doc = rdbRowToDoc(doc);
      }
      var id = doc._id || doc.id || '';
      var slot = doc.slot || '';
      if (id === DOC_IDS.meta || slot === 'meta') {
        map.meta = doc;
      } else if (id === DOC_IDS.member_kid || slot === 'member_kid' || doc.role === 'kid') {
        map.kid = doc;
      } else if (id === DOC_IDS.member_dad || slot === 'member_dad' || doc.role === 'dad') {
        map.dad = doc;
      } else if (id === DOC_IDS.member_mom || slot === 'member_mom' || doc.role === 'mom') {
        map.mom = doc;
      } else if (id === DOC_IDS.voices || slot === 'voices') {
        map.voices = doc;
      }
    }
    return map;
  }

  function rdbRowToDoc(row) {
    if (!row || !row.slot) return null;
    var doc = (row.payload && typeof row.payload === 'object') ? deepClone(row.payload) : {};
    doc.slot = row.slot;
    doc._id = DOC_IDS[row.slot] || doc._id || ('doc_' + row.slot);
    if (row.updated_at !== undefined && row.updated_at !== null) {
      doc.updatedAt = Math.max(Number(doc.updatedAt) || 0, Number(row.updated_at) || 0);
    }
    if (row.updated_by) doc.updatedBy = row.updated_by;
    if (row.owner_uid) doc._openid = row.owner_uid;
    return doc;
  }

  function mergeSingleMember(role, localM, localMeta, remoteDoc, sharedKudosTombstones) {
    var mL = localM && typeof localM === 'object' ? deepClone(localM) : {
      id: role,
      name: DEFAULT_NAMES[role] || role,
      points: 0,
      totalEarned: 0,
      dailyRecords: {},
      tasks: [],
      wishes: [],
      pinnedWishId: null,
      vouchers: [],
      history: [],
      voiceCycle: { queue: [], last: -1 },
      voicePref: ''
    };
    var metaL = localMeta ? deepClone(localMeta) : emptyMemberMeta();

    if (mL.cellClocks && typeof mL.cellClocks === 'object') {
      metaL.cellClocks = mergeCellClocks(metaL.cellClocks, mL.cellClocks, 0);
    }
    if (mL.historyTombstones) metaL.historyTombstones = mergeMaxMap(metaL.historyTombstones, mL.historyTombstones);
    if (mL.voucherTombstones) metaL.voucherTombstones = mergeMaxMap(metaL.voucherTombstones, mL.voucherTombstones);
    if (mL.taskTombstones) metaL.taskTombstones = mergeMaxMap(metaL.taskTombstones, mL.taskTombstones);
    if (mL.wishTombstones) metaL.wishTombstones = mergeMaxMap(metaL.wishTombstones, mL.wishTombstones);

    if (!remoteDoc || typeof remoteDoc !== 'object' || !remoteDoc.member) {
      mL.points = Math.max(0, Math.round(Number(mL.points) || 0));
      mL.totalEarned = calibrateTotalEarned(mL.points, mL.history, mL.vouchers, metaL.voucherTombstones);
      return { member: mL, meta: metaL, newlyUndoneKudosIds: [] };
    }

    var mR = deepClone(remoteDoc.member);
    var localDocTs = Number(metaL.updatedAt) || 0;
    var remoteDocTs = Number(remoteDoc.updatedAt) || 0;

    var localResetAt = Number(metaL.resetAt) || 0;
    var remoteResetAt = Number(remoteDoc.resetAt) || 0;
    var effectiveResetAt = Math.max(localResetAt, remoteResetAt);

    /* 1. 合并各类 Tombstones 与 Clocks */
    var historyTombstones = mergeMaxMap(metaL.historyTombstones, remoteDoc.historyTombstones);
    var voucherTombstones = mergeMaxMap(metaL.voucherTombstones, remoteDoc.voucherTombstones);
    var taskTombstones = mergeMaxMap(metaL.taskTombstones, remoteDoc.taskTombstones);
    var wishTombstones = mergeMaxMap(metaL.wishTombstones, remoteDoc.wishTombstones);
    var cellClocks = mergeCellClocks(metaL.cellClocks, remoteDoc.cellClocks, effectiveResetAt);

    /* 2. 昵称 LWW */
    var nameTsL = Number(metaL.nameUpdatedAt) || 0;
    var nameTsR = Number(remoteDoc.nameUpdatedAt) || 0;
    var finalName = mL.name || DEFAULT_NAMES[role];
    var finalNameTs = nameTsL;
    if (nameTsR > nameTsL && mR.name) {
      finalName = mR.name;
      finalNameTs = nameTsR;
    } else if (nameTsR === nameTsL && mR.name) {
      var defName = DEFAULT_NAMES[role];
      if (finalName === defName && mR.name !== defName) {
        finalName = mR.name;
      } else if (remoteDocTs > localDocTs && mR.name !== finalName && nameTsR > 0) {
        finalName = mR.name;
      }
    }

    /* 3. 任务定义 & 心愿定义 */
    var mergedTasks = mergeVersionedList(
      mL.tasks, mR.tasks,
      metaL.taskClocks, remoteDoc.taskClocks,
      taskTombstones, localDocTs, remoteDocTs
    );
    var mergedWishes = mergeVersionedList(
      mL.wishes, mR.wishes,
      metaL.wishClocks, remoteDoc.wishClocks,
      wishTombstones, localDocTs, remoteDocTs
    );

    /* 4. 置顶冲刺心愿 LWW */
    var pinTsL = Number(metaL.pinnedWishUpdatedAt) || 0;
    var pinTsR = Number(remoteDoc.pinnedWishUpdatedAt) || 0;
    var pinnedWishId = pinTsR > pinTsL ? mR.pinnedWishId : (pinTsL > pinTsR ? mL.pinnedWishId : (mL.pinnedWishId || mR.pinnedWishId || null));
    if (pinnedWishId && !mergedWishes.items.some(function (w) { return w.id === pinnedWishId; })) {
      pinnedWishId = null;
    }

    /* 5. 积分流水 history 并集 + 墓碑 + undo 传播 + 并发同日同任务去重 */
    var histMap = {};
    var addHist = function (arr) {
      if (!Array.isArray(arr)) return;
      for (var i = 0; i < arr.length; i++) {
        var h = arr[i];
        if (!h || typeof h.id !== 'string') continue;
        var hTimeMs = parseTimeMs(h.time);
        if (effectiveResetAt > 0 && hTimeMs > 0 && hTimeMs < effectiveResetAt) continue;
        if (historyTombstones[h.id]) continue;
        if (!histMap[h.id]) {
          histMap[h.id] = deepClone(h);
        } else {
          var existing = histMap[h.id];
          if (h.undone) existing.undone = true;
          if (!existing.targetId && h.targetId) existing.targetId = h.targetId;
          if (!existing.kudosId && h.kudosId) existing.kudosId = h.kudosId;
          if (!existing.voucherId && h.voucherId) existing.voucherId = h.voucherId;
        }
      }
    };
    addHist(mL.history);
    addHist(mR.history);

    var histKeys = Object.keys(histMap);
    for (var ui = 0; ui < histKeys.length; ui++) {
      var uEntry = histMap[histKeys[ui]];
      if (uEntry && uEntry.type === 'undo' && uEntry.targetId && histMap[uEntry.targetId]) {
        histMap[uEntry.targetId].undone = true;
      }
    }

    var newlyUndoneKudosIds = [];
    for (var pi = 0; pi < histKeys.length; pi++) {
      var hItem = histMap[histKeys[pi]];
      if (!hItem) continue;
      if (hItem.type === 'kudos' && hItem.kudosId && sharedKudosTombstones && sharedKudosTombstones[hItem.kudosId]) {
        hItem.undone = true;
      }
      if (hItem.type === 'kudos' && hItem.undone && hItem.kudosId) {
        newlyUndoneKudosIds.push(hItem.kudosId);
      }
      if (hItem.type === 'redeem' && hItem.voucherId && voucherTombstones[hItem.voucherId]) {
        hItem.undone = true;
      }
      if (hItem.type === 'redeem' && hItem.undone && hItem.voucherId && !voucherTombstones[hItem.voucherId]) {
        voucherTombstones[hItem.voucherId] = nowMs();
      }
    }

    /* 离线双机并发勾选同一 (day, taskId) 去重 */
    var activeEarnByCell = {};
    for (var ei = 0; ei < histKeys.length; ei++) {
      var eh = histMap[histKeys[ei]];
      if (!eh || eh.type !== 'earn' || eh.undone || !eh.day || !eh.taskId) continue;
      var cellKey = eh.day + '::' + eh.taskId;
      if (!activeEarnByCell[cellKey]) activeEarnByCell[cellKey] = [eh];
      else activeEarnByCell[cellKey].push(eh);
    }
    var cellGroupKeys = Object.keys(activeEarnByCell);
    for (var gi = 0; gi < cellGroupKeys.length; gi++) {
      var group = activeEarnByCell[cellGroupKeys[gi]];
      if (group.length > 1) {
        group.sort(function (a, b) {
          var dt = parseTimeMs(a.time) - parseTimeMs(b.time);
          if (dt !== 0) return dt;
          return a.id < b.id ? -1 : (a.id > b.id ? 1 : 0);
        });
        for (var dup = 1; dup < group.length; dup++) {
          delete histMap[group[dup].id];
        }
      }
    }

    var mergedHistory = Object.keys(histMap).map(function (k) { return histMap[k]; });
    /* 按时间升序排列，与 index.html 的 push() + renderMemberArchive().slice().reverse() 100% 一致 */
    mergedHistory.sort(function (a, b) {
      var dt = parseTimeMs(a.time) - parseTimeMs(b.time);
      if (dt !== 0) return dt;
      return a.id < b.id ? -1 : (a.id > b.id ? 1 : 0);
    });

    /* 6. 打卡记录 dailyRecords */
    var dailySetMap = {};
    var addDaily = function (rec) {
      if (!rec || typeof rec !== 'object') return;
      var days = Object.keys(rec);
      for (var d = 0; d < days.length; d++) {
        var dayStr = days[d];
        var arr = rec[dayStr];
        if (!Array.isArray(arr)) continue;
        if (!dailySetMap[dayStr]) dailySetMap[dayStr] = {};
        for (var t = 0; t < arr.length; t++) {
          if (typeof arr[t] === 'string' && arr[t]) {
            dailySetMap[dayStr][arr[t]] = true;
          }
        }
      }
    };
    if (effectiveResetAt === 0 || localResetAt >= effectiveResetAt) addDaily(mL.dailyRecords);
    if (effectiveResetAt === 0 || remoteResetAt >= effectiveResetAt) addDaily(mR.dailyRecords);

    var undoneEarnCells = {};
    var activeEarnCells = {};
    for (var hi = 0; hi < mergedHistory.length; hi++) {
      var hh = mergedHistory[hi];
      if (hh.type === 'earn' && hh.day && hh.taskId) {
        var ck = hh.day + '::' + hh.taskId;
        if (hh.undone) {
          undoneEarnCells[ck] = Math.max(undoneEarnCells[ck] || 0, parseTimeMs(hh.time));
        } else {
          activeEarnCells[ck] = true;
        }
      }
    }
    var scanTombstonedEarn = function (arr) {
      if (!Array.isArray(arr)) return;
      for (var i = 0; i < arr.length; i++) {
        var h = arr[i];
        if (h && h.type === 'earn' && h.day && h.taskId && historyTombstones[h.id]) {
          var ck = h.day + '::' + h.taskId;
          undoneEarnCells[ck] = Math.max(undoneEarnCells[ck] || 0, historyTombstones[h.id]);
        }
      }
    };
    scanTombstonedEarn(mL.history);
    scanTombstonedEarn(mR.history);

    var undoneKeys = Object.keys(undoneEarnCells);
    for (var uk = 0; uk < undoneKeys.length; uk++) {
      var uCell = undoneKeys[uk];
      if (activeEarnCells[uCell]) continue;
      var partsU = uCell.split('::');
      if (partsU.length === 2 && dailySetMap[partsU[0]]) {
        var clkU = cellClocks[uCell];
        if (!clkU || !clkU.checked || (Number(clkU.ts) || 0) <= undoneEarnCells[uCell]) {
          delete dailySetMap[partsU[0]][partsU[1]];
        }
      }
    }

    var clockKeys = Object.keys(cellClocks);
    for (var ci = 0; ci < clockKeys.length; ci++) {
      var cKey = clockKeys[ci];
      var sep = cKey.indexOf('::');
      if (sep <= 0) continue;
      var dStr = cKey.slice(0, sep);
      var tId = cKey.slice(sep + 2);
      var clk = cellClocks[cKey];
      if (clk.checked) {
        if (!dailySetMap[dStr]) dailySetMap[dStr] = {};
        dailySetMap[dStr][tId] = true;
      } else if (dailySetMap[dStr]) {
        delete dailySetMap[dStr][tId];
      }
    }

    var mergedDailyRecords = {};
    var dKeys = Object.keys(dailySetMap).sort();
    for (var di = 0; di < dKeys.length; di++) {
      var dk = dKeys[di];
      var tids = Object.keys(dailySetMap[dk]);
      if (tids.length > 0) mergedDailyRecords[dk] = tids;
    }

    /* 7. 礼券票夹 vouchers 并集 + voucherTombstones + 已圆梦单调保真 */
    var vMap = {};
    var addVouchers = function (arr) {
      if (!Array.isArray(arr)) return;
      for (var i = 0; i < arr.length; i++) {
        var v = arr[i];
        if (!v || typeof v.id !== 'string') continue;
        if (voucherTombstones[v.id]) continue;
        if (effectiveResetAt > 0 && parseTimeMs(v.redeemedAt) > 0 && parseTimeMs(v.redeemedAt) < effectiveResetAt) continue;
        if (!vMap[v.id]) {
          vMap[v.id] = deepClone(v);
        } else {
          var cur = vMap[v.id];
          var curFulfilled = Boolean(cur.fulfilledAt || cur.status === 'fulfilled');
          var newFulfilled = Boolean(v.fulfilledAt || v.status === 'fulfilled');
          if (curFulfilled || newFulfilled) {
            var fA = cur.fulfilledAt || null;
            var fB = v.fulfilledAt || null;
            if (fA && fB) {
              cur.fulfilledAt = parseTimeMs(fA) <= parseTimeMs(fB) ? fA : fB;
            } else {
              cur.fulfilledAt = fA || fB || new Date().toISOString();
            }
            if (cur.status !== undefined || v.status !== undefined) {
              cur.status = 'fulfilled';
            }
          }
        }
      }
    };
    addVouchers(mL.vouchers);
    addVouchers(mR.vouchers);

    var mergedVouchers = Object.keys(vMap).map(function (k) { return vMap[k]; });
    mergedVouchers.sort(function (a, b) {
      var dt = parseTimeMs(a.redeemedAt) - parseTimeMs(b.redeemedAt);
      if (dt !== 0) return dt;
      return a.id < b.id ? -1 : (a.id > b.id ? 1 : 0);
    });

    /* 8. 核心积分一致性（扣分同步扣减累计有效星光，心愿兑换保留累计有效星光，防旧端虚高 totalEarned 回滚） */
    var localHistTotals = calcHistoryTotals(mL.history, mL.vouchers, metaL.voucherTombstones);
    var remoteHistTotals = calcHistoryTotals(mR.history, mR.vouchers, remoteDoc.voucherTombstones);
    var mergedHistTotals = calcHistoryTotals(mergedHistory, mergedVouchers, voucherTombstones);

    var localPtsOffset = (Number(mL.points) || 0) - localHistTotals.points;
    var remotePtsOffset = (Number(mR.points) || 0) - remoteHistTotals.points;

    var pickBaseline = function (offL, offR) {
      if (effectiveResetAt > 0 && localResetAt !== remoteResetAt) {
        return remoteResetAt > localResetAt ? offR : offL;
      }
      if (offL === offR) return offL;
      if (offL === 0 && (!mL.history || mL.history.length === 0) && (Number(mL.points) || 0) === 0) return offR;
      if (offR === 0 && (!mR.history || mR.history.length === 0) && (Number(mR.points) || 0) === 0) return offL;
      if (remoteDocTs > localDocTs) return offR;
      if (localDocTs > remoteDocTs) return offL;
      return Math.max(offL, offR);
    };

    var basePts = pickBaseline(localPtsOffset, remotePtsOffset);

    var finalPoints = Math.max(0, Math.round(basePts + mergedHistTotals.points));
    var finalTotalEarned = calibrateTotalEarned(finalPoints, mergedHistory, mergedVouchers, voucherTombstones);

    var mergedMember = {
      id: role,
      name: finalName,
      points: finalPoints,
      totalEarned: finalTotalEarned,
      dailyRecords: mergedDailyRecords,
      tasks: mergedTasks.items,
      wishes: mergedWishes.items,
      pinnedWishId: pinnedWishId,
      vouchers: mergedVouchers,
      history: mergedHistory,
      voiceCycle: mL.voiceCycle || mR.voiceCycle || { queue: [], last: -1 },
      voicePref: typeof mL.voicePref === 'string' ? mL.voicePref : (mR.voicePref || '')
    };

    var mergedMeta = {
      nameUpdatedAt: finalNameTs,
      pinnedWishUpdatedAt: Math.max(pinTsL, pinTsR),
      cellClocks: cellClocks,
      historyTombstones: historyTombstones,
      voucherTombstones: voucherTombstones,
      taskTombstones: taskTombstones,
      wishTombstones: wishTombstones,
      taskClocks: mergedTasks.clocks,
      wishClocks: mergedWishes.clocks,
      resetAt: effectiveResetAt
    };

    return { member: mergedMember, meta: mergedMeta, newlyUndoneKudosIds: newlyUndoneKudosIds };
  }

  function mergeStates(localState, remoteDocs) {
    var local = localState && typeof localState === 'object' ? deepClone(localState) : {
      version: 4,
      familyTitle: DEFAULT_FAMILY_TITLE,
      activeSeat: 'kid',
      sound: true,
      members: {},
      family: { kudos: [], coopWishes: [] }
    };
    var localSync = normalizeSyncMeta(local._sync);
    var rMap = indexRemoteDocs(remoteDocs);
    var remoteMeta = rMap.meta;

    var kudosTombstones = mergeMaxMap(
      localSync.kudosTombstones,
      remoteMeta && remoteMeta.kudosTombstones
    );

    var mergedMembers = {};
    var mergedMembersMeta = {};
    for (var i = 0; i < MEMBER_IDS.length; i++) {
      var role = MEMBER_IDS[i];
      var res = mergeSingleMember(
        role,
        local.members && local.members[role],
        localSync.members[role],
        rMap[role],
        kudosTombstones
      );
      mergedMembers[role] = res.member;
      mergedMembersMeta[role] = res.meta;
      for (var k = 0; k < res.newlyUndoneKudosIds.length; k++) {
        var kid = res.newlyUndoneKudosIds[k];
        if (!kudosTombstones[kid]) kudosTombstones[kid] = nowMs();
      }
    }

    var localFamilyResetAt = Number(localSync.familyResetAt) || 0;
    var remoteFamilyResetAt = Number(remoteMeta && remoteMeta.resetAt) || 0;
    var effectiveFamilyResetAt = Math.max(localFamilyResetAt, remoteFamilyResetAt);

    var titleTsL = Number(localSync.familyTitleUpdatedAt) || 0;
    var titleTsR = Number(remoteMeta && remoteMeta.familyTitleUpdatedAt) || 0;
    var finalTitle = local.familyTitle || DEFAULT_FAMILY_TITLE;
    var finalTitleTs = titleTsL;
    if (remoteMeta && typeof remoteMeta.familyTitle === 'string' && remoteMeta.familyTitle.trim()) {
      if (titleTsR > titleTsL) {
        finalTitle = remoteMeta.familyTitle.trim();
        finalTitleTs = titleTsR;
      } else if (titleTsR === titleTsL && finalTitle === DEFAULT_FAMILY_TITLE && remoteMeta.familyTitle.trim() !== DEFAULT_FAMILY_TITLE) {
        finalTitle = remoteMeta.familyTitle.trim();
      }
    }

    var localKudos = (local.family && Array.isArray(local.family.kudos))
      ? local.family.kudos
      : (Array.isArray(local.kudosWall) ? local.kudosWall : []);
    var remoteKudos = remoteMeta
      ? (Array.isArray(remoteMeta.kudosWall) ? remoteMeta.kudosWall : (Array.isArray(remoteMeta.kudos) ? remoteMeta.kudos : []))
      : [];

    var kMap = {};
    var addKudos = function (arr) {
      if (!Array.isArray(arr)) return;
      for (var idx = 0; idx < arr.length; idx++) {
        var item = arr[idx];
        if (!item || typeof item.id !== 'string') continue;
        if (kudosTombstones[item.id]) continue;
        if (effectiveFamilyResetAt > 0 && parseTimeMs(item.time) > 0 && parseTimeMs(item.time) < effectiveFamilyResetAt) continue;
        if (!kMap[item.id]) kMap[item.id] = deepClone(item);
      }
    };
    addKudos(localKudos);
    addKudos(remoteKudos);

    var mergedKudos = Object.keys(kMap).map(function (id) { return kMap[id]; });
    mergedKudos.sort(function (a, b) {
      var dt = parseTimeMs(a.time) - parseTimeMs(b.time);
      if (dt !== 0) return dt;
      return a.id < b.id ? -1 : (a.id > b.id ? 1 : 0);
    });

    var localCoop = (local.family && Array.isArray(local.family.coopWishes))
      ? local.family.coopWishes
      : (Array.isArray(local.coopWishes) ? local.coopWishes : []);
    var remoteCoop = (remoteMeta && Array.isArray(remoteMeta.coopWishes)) ? remoteMeta.coopWishes : [];
    var coopTombstones = mergeMaxMap(localSync.coopWishTombstones, remoteMeta && remoteMeta.coopWishTombstones);

    var mergedCoop = mergeVersionedList(
      localCoop,
      remoteCoop,
      localSync.coopWishClocks,
      remoteMeta && remoteMeta.coopWishClocks,
      coopTombstones,
      0,
      Number(remoteMeta && remoteMeta.updatedAt) || 0,
      { monotonicAchievedAt: true, resetAt: effectiveFamilyResetAt }
    );

    return {
      version: local.version || 4,
      familyTitle: finalTitle,
      activeSeat: local.activeSeat || 'kid',
      sound: local.sound !== false,
      members: mergedMembers,
      family: {
        kudos: mergedKudos,
        coopWishes: mergedCoop.items
      },
      _sync: {
        familyTitleUpdatedAt: finalTitleTs,
        kudosTombstones: kudosTombstones,
        coopWishTombstones: coopTombstones,
        coopWishClocks: mergedCoop.clocks,
        familyResetAt: effectiveFamilyResetAt,
        members: mergedMembersMeta,
        voices: localSync.voices
      }
    };
  }

  /* =========================================================
     6. 零依赖标准 ISO/IEC 18004 Byte-Mode QR Code SVG 生成器
        支持 Version 1–20, EC Level L/M, GF(256) RS, 8 掩码评估
     ========================================================= */
  var QR_GF_EXP = new Uint8Array(512);
  var QR_GF_LOG = new Uint8Array(256);
  (function initGaloisField() {
    var x = 1;
    for (var i = 0; i < 255; i++) {
      QR_GF_EXP[i] = x;
      QR_GF_LOG[x] = i;
      x <<= 1;
      if (x & 0x100) x ^= 0x11d;
    }
    for (var j = 255; j < 512; j++) {
      QR_GF_EXP[j] = QR_GF_EXP[j - 255];
    }
  })();

  function qrGfMul(a, b) {
    if (a === 0 || b === 0) return 0;
    return QR_GF_EXP[QR_GF_LOG[a] + QR_GF_LOG[b]];
  }

  function qrRsGeneratorPoly(ecLen) {
    var poly = [1];
    for (var i = 0; i < ecLen; i++) {
      var next = new Array(poly.length + 1);
      for (var k = 0; k < next.length; k++) next[k] = 0;
      var factor = QR_GF_EXP[i];
      for (var j = 0; j < poly.length; j++) {
        next[j] ^= poly[j];
        next[j + 1] ^= qrGfMul(poly[j], factor);
      }
      poly = next;
    }
    return poly;
  }

  function qrRsComputeRemainder(data, ecLen) {
    var gen = qrRsGeneratorPoly(ecLen);
    var rem = new Uint8Array(ecLen);
    for (var i = 0; i < data.length; i++) {
      var factor = data[i] ^ rem[0];
      for (var j = 0; j < ecLen - 1; j++) {
        rem[j] = rem[j + 1] ^ qrGfMul(gen[j + 1], factor);
      }
      rem[ecLen - 1] = qrGfMul(gen[ecLen], factor);
    }
    return rem;
  }

  var QR_ALIGN_POS = [
    null,
    [],
    [6, 18],
    [6, 22],
    [6, 26],
    [6, 30],
    [6, 34],
    [6, 22, 38],
    [6, 24, 42],
    [6, 26, 46],
    [6, 28, 50],
    [6, 30, 54],
    [6, 32, 58],
    [6, 34, 62],
    [6, 26, 46, 66],
    [6, 26, 48, 70],
    [6, 26, 50, 74],
    [6, 30, 54, 78],
    [6, 30, 56, 82],
    [6, 30, 58, 86],
    [6, 34, 62, 90]
  ];

  var QR_RS_TABLE = {
    M: [
      null,
      [10, [[1, 16]]],
      [16, [[1, 28]]],
      [26, [[1, 44]]],
      [18, [[2, 32]]],
      [24, [[2, 43]]],
      [16, [[4, 27]]],
      [18, [[4, 31]]],
      [22, [[2, 38], [2, 39]]],
      [22, [[3, 36], [2, 37]]],
      [26, [[4, 43], [1, 44]]],
      [30, [[1, 50], [4, 51]]],
      [22, [[6, 36], [2, 37]]],
      [22, [[8, 37], [1, 38]]],
      [24, [[4, 40], [5, 41]]],
      [24, [[5, 41], [5, 42]]],
      [28, [[7, 45], [3, 46]]],
      [28, [[10, 46], [1, 47]]],
      [26, [[9, 43], [4, 44]]],
      [26, [[3, 44], [11, 45]]],
      [26, [[3, 41], [13, 42]]]
    ],
    L: [
      null,
      [7, [[1, 19]]],
      [10, [[1, 34]]],
      [15, [[1, 55]]],
      [20, [[1, 80]]],
      [26, [[1, 108]]],
      [18, [[2, 68]]],
      [20, [[2, 78]]],
      [24, [[2, 97]]],
      [30, [[2, 116]]],
      [18, [[2, 68], [2, 69]]],
      [20, [[4, 81]]],
      [24, [[2, 92], [2, 93]]],
      [26, [[4, 107]]],
      [30, [[3, 115], [1, 116]]],
      [22, [[5, 87], [1, 88]]],
      [24, [[5, 98], [1, 99]]],
      [28, [[1, 107], [5, 108]]],
      [30, [[5, 120], [1, 121]]],
      [28, [[3, 113], [4, 114]]],
      [28, [[3, 107], [5, 108]]]
    ]
  };

  var QR_EC_FORMAT_BITS = { L: 1, M: 0 };

  function qrSelectVersion(byteLen) {
    var levels = ['M', 'L'];
    for (var li = 0; li < levels.length; li++) {
      var lvl = levels[li];
      for (var v = 1; v <= 20; v++) {
        var entry = QR_RS_TABLE[lvl][v];
        var groups = entry[1];
        var totalDataCw = 0;
        for (var g = 0; g < groups.length; g++) {
          totalDataCw += groups[g][0] * groups[g][1];
        }
        var headerBits = 4 + (v <= 9 ? 8 : 16);
        var capBytes = Math.floor((totalDataCw * 8 - headerBits) / 8);
        if (byteLen <= capBytes) {
          return { version: v, level: lvl, totalDataCw: totalDataCw, ecPerBlock: entry[0], groups: groups };
        }
      }
    }
    throw new Error('二维码内容过长（超过 858 字节），请关闭免密或缩短链接后重试');
  }

  function qrEncodeCodewords(bytes, spec) {
    var bits = [];
    var pushBits = function (val, len) {
      for (var i = len - 1; i >= 0; i--) bits.push((val >>> i) & 1);
    };

    pushBits(4, 4);
    pushBits(bytes.length, spec.version <= 9 ? 8 : 16);
    for (var i = 0; i < bytes.length; i++) pushBits(bytes[i], 8);

    var totalDataBits = spec.totalDataCw * 8;
    var termLen = Math.min(4, totalDataBits - bits.length);
    for (var t = 0; t < termLen; t++) bits.push(0);
    while (bits.length % 8 !== 0) bits.push(0);

    var dataCw = [];
    for (var b = 0; b < bits.length; b += 8) {
      var byteVal = 0;
      for (var k = 0; k < 8; k++) byteVal = (byteVal << 1) | bits[b + k];
      dataCw.push(byteVal);
    }

    var padToggle = true;
    while (dataCw.length < spec.totalDataCw) {
      dataCw.push(padToggle ? 0xec : 0x11);
      padToggle = !padToggle;
    }

    var dataBlocks = [];
    var ecBlocks = [];
    var offset = 0;
    var maxDataLen = 0;
    for (var g = 0; g < spec.groups.length; g++) {
      var count = spec.groups[g][0];
      var dLen = spec.groups[g][1];
      if (dLen > maxDataLen) maxDataLen = dLen;
      for (var c = 0; c < count; c++) {
        var blk = dataCw.slice(offset, offset + dLen);
        offset += dLen;
        dataBlocks.push(blk);
        ecBlocks.push(qrRsComputeRemainder(blk, spec.ecPerBlock));
      }
    }

    var finalCw = [];
    for (var di = 0; di < maxDataLen; di++) {
      for (var bi = 0; bi < dataBlocks.length; bi++) {
        if (di < dataBlocks[bi].length) finalCw.push(dataBlocks[bi][di]);
      }
    }
    for (var ei = 0; ei < spec.ecPerBlock; ei++) {
      for (var ebi = 0; ebi < ecBlocks.length; ebi++) {
        finalCw.push(ecBlocks[ebi][ei]);
      }
    }
    return finalCw;
  }

  function qrFormatBch(ecBits, mask) {
    var data = (ecBits << 3) | mask;
    var rem = data << 10;
    for (var i = 14; i >= 10; i--) {
      if ((rem >>> i) & 1) rem ^= (0x537 << (i - 10));
    }
    return ((data << 10) | rem) ^ 0x5412;
  }

  function qrVersionBch(version) {
    var rem = version << 12;
    for (var i = 17; i >= 12; i--) {
      if ((rem >>> i) & 1) rem ^= (0x1f25 << (i - 12));
    }
    return (version << 12) | rem;
  }

  function qrMaskPredicate(mask, r, c) {
    switch (mask) {
      case 0: return ((r + c) % 2) === 0;
      case 1: return (r % 2) === 0;
      case 2: return (c % 3) === 0;
      case 3: return ((r + c) % 3) === 0;
      case 4: return ((Math.floor(r / 2) + Math.floor(c / 3)) % 2) === 0;
      case 5: return (((r * c) % 2) + ((r * c) % 3)) === 0;
      case 6: return ((((r * c) % 2) + ((r * c) % 3)) % 2) === 0;
      case 7: return ((((r + c) % 2) + ((r * c) % 3)) % 2) === 0;
      default: return false;
    }
  }

  function qrBuildBaseMatrix(version) {
    var N = 17 + 4 * version;
    var modules = new Array(N);
    var isFunc = new Array(N);
    for (var r = 0; r < N; r++) {
      modules[r] = new Uint8Array(N);
      isFunc[r] = new Uint8Array(N);
    }

    var setFunc = function (row, col, dark) {
      if (row < 0 || row >= N || col < 0 || col >= N) return;
      modules[row][col] = dark ? 1 : 0;
      isFunc[row][col] = 1;
    };

    var drawFinder = function (top, left) {
      for (var dr = -1; dr <= 7; dr++) {
        for (var dc = -1; dc <= 7; dc++) {
          var rr = top + dr;
          var cc = left + dc;
          if (rr < 0 || rr >= N || cc < 0 || cc >= N) continue;
          var inOuter = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6;
          var dark = inOuter && (
            dr === 0 || dr === 6 || dc === 0 || dc === 6 ||
            (dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4)
          );
          setFunc(rr, cc, dark);
        }
      }
    };
    drawFinder(0, 0);
    drawFinder(0, N - 7);
    drawFinder(N - 7, 0);

    for (var i = 8; i < N - 8; i++) {
      setFunc(6, i, i % 2 === 0);
      setFunc(i, 6, i % 2 === 0);
    }

    var pos = QR_ALIGN_POS[version];
    for (var a = 0; a < pos.length; a++) {
      for (var b = 0; b < pos.length; b++) {
        var cr = pos[a];
        var cc = pos[b];
        if ((a === 0 && b === 0) || (a === 0 && b === pos.length - 1) || (a === pos.length - 1 && b === 0)) {
          continue;
        }
        for (var dr = -2; dr <= 2; dr++) {
          for (var dc = -2; dc <= 2; dc++) {
            var dist = Math.max(Math.abs(dr), Math.abs(dc));
            setFunc(cr + dr, cc + dc, dist !== 1);
          }
        }
      }
    }

    for (var f = 0; f <= 8; f++) {
      if (f !== 6) {
        setFunc(8, f, false);
        setFunc(f, 8, false);
      }
    }
    for (var f2 = N - 8; f2 < N; f2++) {
      setFunc(8, f2, false);
      setFunc(f2, 8, false);
    }
    setFunc(N - 8, 8, true);

    if (version >= 7) {
      var vBits = qrVersionBch(version);
      for (var vi = 0; vi < 18; vi++) {
        var bit = ((vBits >>> vi) & 1) === 1;
        var row = Math.floor(vi / 3);
        var col = N - 11 + (vi % 3);
        setFunc(row, col, bit);
        setFunc(col, row, bit);
      }
    }

    return { size: N, modules: modules, isFunc: isFunc };
  }

  function qrPlaceDataBits(base, codewords) {
    var N = base.size;
    var bitIdx = 0;
    var totalBits = codewords.length * 8;
    var upward = true;

    for (var right = N - 1; right >= 1; right -= 2) {
      if (right === 6) right = 5;
      for (var step = 0; step < N; step++) {
        var r = upward ? (N - 1 - step) : step;
        for (var j = 0; j < 2; j++) {
          var c = right - j;
          if (!base.isFunc[r][c]) {
            var bit = 0;
            if (bitIdx < totalBits) {
              bit = (codewords[bitIdx >>> 3] >>> (7 - (bitIdx & 7))) & 1;
              bitIdx++;
            }
            base.modules[r][c] = bit;
          }
        }
      }
      upward = !upward;
    }
  }

  function qrWriteFormatBits(modules, N, ecBits, mask) {
    var bits = qrFormatBch(ecBits, mask);
    for (var i = 0; i <= 5; i++) modules[8][i] = (bits >>> (14 - i)) & 1;
    modules[8][7] = (bits >>> 8) & 1;
    modules[8][8] = (bits >>> 7) & 1;
    modules[7][8] = (bits >>> 6) & 1;
    for (var j = 0; j <= 5; j++) modules[5 - j][8] = (bits >>> (5 - j)) & 1;
    for (var k = 0; k < 7; k++) modules[N - 1 - k][8] = (bits >>> (14 - k)) & 1;
    for (var m = 0; m < 8; m++) modules[8][N - 8 + m] = (bits >>> (7 - m)) & 1;
    modules[N - 8][8] = 1;
  }

  function qrEvalPenalty(modules, N) {
    var penalty = 0;
    var r, c;

    for (r = 0; r < N; r++) {
      var runColor = modules[r][0];
      var runLen = 1;
      for (c = 1; c < N; c++) {
        if (modules[r][c] === runColor) {
          runLen++;
        } else {
          if (runLen >= 5) penalty += 3 + (runLen - 5);
          runColor = modules[r][c];
          runLen = 1;
        }
      }
      if (runLen >= 5) penalty += 3 + (runLen - 5);
    }
    for (c = 0; c < N; c++) {
      var cColor = modules[0][c];
      var cLen = 1;
      for (r = 1; r < N; r++) {
        if (modules[r][c] === cColor) {
          cLen++;
        } else {
          if (cLen >= 5) penalty += 3 + (cLen - 5);
          cColor = modules[r][c];
          cLen = 1;
        }
      }
      if (cLen >= 5) penalty += 3 + (cLen - 5);
    }

    for (r = 0; r < N - 1; r++) {
      for (c = 0; c < N - 1; c++) {
        var v = modules[r][c];
        if (v === modules[r][c + 1] && v === modules[r + 1][c] && v === modules[r + 1][c + 1]) {
          penalty += 3;
        }
      }
    }

    var matchP1 = function (get, idx) {
      return get(idx) === 1 && get(idx + 1) === 0 && get(idx + 2) === 1 && get(idx + 3) === 1 &&
        get(idx + 4) === 1 && get(idx + 5) === 0 && get(idx + 6) === 1 &&
        get(idx + 7) === 0 && get(idx + 8) === 0 && get(idx + 9) === 0 && get(idx + 10) === 0;
    };
    var matchP2 = function (get, idx) {
      return get(idx) === 0 && get(idx + 1) === 0 && get(idx + 2) === 0 && get(idx + 3) === 0 &&
        get(idx + 4) === 1 && get(idx + 5) === 0 && get(idx + 6) === 1 && get(idx + 7) === 1 &&
        get(idx + 8) === 1 && get(idx + 9) === 0 && get(idx + 10) === 1;
    };
    for (r = 0; r < N; r++) {
      var rowRef = modules[r];
      var getRow = function (i) { return rowRef[i]; };
      for (c = 0; c <= N - 11; c++) {
        if (matchP1(getRow, c) || matchP2(getRow, c)) penalty += 40;
      }
    }
    for (c = 0; c < N; c++) {
      var colIdx = c;
      var getCol = function (i) { return modules[i][colIdx]; };
      for (r = 0; r <= N - 11; r++) {
        if (matchP1(getCol, r) || matchP2(getCol, r)) penalty += 40;
      }
    }

    var darkCount = 0;
    for (r = 0; r < N; r++) {
      for (c = 0; c < N; c++) {
        if (modules[r][c]) darkCount++;
      }
    }
    var total = N * N;
    var k = Math.floor(Math.abs(darkCount * 20 - total * 10) / total);
    penalty += k * 10;

    return penalty;
  }

  function generateQrMatrix(text) {
    var bytes = utf8ToBytes(String(text || ''));
    var spec = qrSelectVersion(bytes.length);
    var codewords = qrEncodeCodewords(bytes, spec);
    var base = qrBuildBaseMatrix(spec.version);
    qrPlaceDataBits(base, codewords);

    var N = base.size;
    var ecBits = QR_EC_FORMAT_BITS[spec.level];
    var bestMask = 0;
    var bestPenalty = Infinity;
    var bestModules = null;

    for (var mask = 0; mask < 8; mask++) {
      var trial = new Array(N);
      for (var r = 0; r < N; r++) {
        trial[r] = new Uint8Array(N);
        for (var c = 0; c < N; c++) {
          var bit = base.modules[r][c];
          if (!base.isFunc[r][c] && qrMaskPredicate(mask, r, c)) {
            bit ^= 1;
          }
          trial[r][c] = bit;
        }
      }
      qrWriteFormatBits(trial, N, ecBits, mask);
      var pen = qrEvalPenalty(trial, N);
      if (pen < bestPenalty) {
        bestPenalty = pen;
        bestMask = mask;
        bestModules = trial;
      }
    }

    return {
      version: spec.version,
      level: spec.level,
      mask: bestMask,
      size: N,
      modules: bestModules
    };
  }

  function renderQrSvg(text, sizePx) {
    var px = Number(sizePx) > 0 ? Math.round(Number(sizePx)) : 220;
    var qr = generateQrMatrix(text);
    var N = qr.size;
    var quiet = 4;
    var total = N + quiet * 2;
    var paths = [];

    for (var r = 0; r < N; r++) {
      var row = qr.modules[r];
      var c = 0;
      while (c < N) {
        if (row[c]) {
          var start = c;
          while (c < N && row[c]) c++;
          var run = c - start;
          paths.push('M' + (start + quiet) + ',' + (r + quiet) + 'h' + run + 'v1h-' + run + 'z');
        } else {
          c++;
        }
      }
    }

    return (
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ' + total + ' ' + total + '" ' +
      'width="' + px + '" height="' + px + '" shape-rendering="crispEdges" ' +
      'data-qr-version="' + qr.version + '" data-qr-level="' + qr.level + '" data-qr-mask="' + qr.mask + '" ' +
      'role="img" aria-label="家庭云同步绑定二维码">' +
      '<rect width="' + total + '" height="' + total + '" fill="#ffffff"/>' +
      '<path d="' + paths.join('') + '" fill="#1f2924"/>' +
      '</svg>'
    );
  }

  /* =========================================================
     7. CloudBase Web SDK v3 动态懒加载与运行时状态
     ========================================================= */
  var config = loadConfig();
  var persistedMeta = loadPersistedMeta();
  var dirtyQueue = loadDirtyQueue();
  var hooks = {};
  var sessionPassword = ''; /* 安全铁律：仅存于内存，永不落盘 localStorage */

  var sdkLoadPromise = null;
  var cbApp = null;
  var cbAuth = null;
  var cbRdb = null;
  var cbDb = null;
  var dbMode = 'none'; /* 'rdb' | 'doc' | 'none' */
  var cbWatcher = null;
  var cbRealtimeChannel = null;
  var cbRealtimeFallbackTimer = null;
  var smartPollTimer = null;
  var smartPollActive = false;
  var pollInFlight = false;

  var isConnected = false;
  var currentUid = null;
  var cachedRemoteDocs = {};
  var inlineVoiceDataUrls = { kid: null, dad: null, mom: null };
  var knownRemoteVersions = {}; /* slot -> { updatedAt, updatedBy } */
  var lastLocalWriteAt = {};    /* slot -> ts */
  var lastSyncedHashes = {};

  var pushTimer = null;
  var reconnectTimer = null;
  var reconnectAttempts = 0;
  var isSyncing = false;
  var applyingRemote = false;
  var lifecycleBound = false;

  var status = {
    phase: config.enabled && config.envId ? 'offline' : 'unconfigured',
    realtimeMode: 'none',
    label: config.enabled && config.envId ? '等待连接' : '未开启云同步',
    detail: config.enabled && config.envId ? '等待连接腾讯云开发双手机同步' : '开启后可与家人手机实时同步积分与语音',
    lastSyncAt: null,
    pendingCount: Object.keys(dirtyQueue.dirtySlots || {}).length,
    uid: null,
    envId: config.envId || '',
    voiceSync: config.voiceSync !== false
  };

  function buildPublicStatus() {
    return {
      phase: status.phase,
      realtimeMode: status.realtimeMode,
      label: status.label,
      detail: status.detail,
      lastSyncAt: status.lastSyncAt,
      pendingCount: Object.keys(dirtyQueue.dirtySlots || {}).length,
      uid: currentUid,
      envId: config.envId || '',
      voiceSync: config.voiceSync !== false
    };
  }

  function emitStatus(patch) {
    if (patch && typeof patch === 'object') {
      var keys = Object.keys(patch);
      for (var i = 0; i < keys.length; i++) {
        status[keys[i]] = patch[keys[i]];
      }
    }
    status.pendingCount = Object.keys(dirtyQueue.dirtySlots || {}).length;
    status.uid = currentUid;
    status.envId = config.envId || '';
    status.voiceSync = config.voiceSync !== false;

    if (hooks && typeof hooks.onStatusChange === 'function') {
      try {
        hooks.onStatusChange(buildPublicStatus());
      } catch (e) {}
    }
  }

  function loadCloudBaseSdk() {
    if (globalScope && globalScope.__CLOUDBASE_MOCK__) {
      return Promise.resolve(globalScope.__CLOUDBASE_MOCK__);
    }
    if (globalScope && globalScope.cloudbase && typeof globalScope.cloudbase.init === 'function') {
      return Promise.resolve(globalScope.cloudbase);
    }
    if (sdkLoadPromise) return sdkLoadPromise;

    sdkLoadPromise = new Promise(function (resolve, reject) {
      if (!globalScope || !globalScope.document) {
        sdkLoadPromise = null;
        reject(new Error('当前环境缺少浏览器 DOM，无法加载腾讯云开发 SDK'));
        return;
      }
      var settled = false;
      var timer = setTimeout(function () {
        if (settled) return;
        settled = true;
        sdkLoadPromise = null;
        reject(new Error('云同步组件加载超时（12秒），请检查网络后重试'));
      }, SDK_LOAD_TIMEOUT_MS);

      var script = globalScope.document.createElement('script');
      script.src = SDK_CDN_URL;
      script.async = true;
      script.onload = function () {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (globalScope.cloudbase && typeof globalScope.cloudbase.init === 'function') {
          resolve(globalScope.cloudbase);
        } else {
          sdkLoadPromise = null;
          reject(new Error('腾讯云开发 SDK 加载完成但初始化入口不可用'));
        }
      };
      script.onerror = function () {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        sdkLoadPromise = null;
        reject(new Error('无法连接到腾讯云开发 CDN，请检查网络连接或稍后重试'));
      };
      (globalScope.document.head || globalScope.document.documentElement).appendChild(script);
    });

    return sdkLoadPromise;
  }

  /* =========================================================
     8. 文档打包 / 指纹 / 本地状态读取
     ========================================================= */
  function getLocalStateWithMeta() {
    var st = (hooks && typeof hooks.getState === 'function') ? hooks.getState() : null;
    if (!st || typeof st !== 'object') return null;
    var cloned = deepClone(st);
    var fromState = normalizeSyncMeta(cloned._sync);
    var mergedMeta = normalizeSyncMeta(persistedMeta);
    mergedMeta.familyTitleUpdatedAt = Math.max(mergedMeta.familyTitleUpdatedAt, fromState.familyTitleUpdatedAt);
    mergedMeta.kudosTombstones = mergeMaxMap(mergedMeta.kudosTombstones, fromState.kudosTombstones);
    mergedMeta.coopWishTombstones = mergeMaxMap(mergedMeta.coopWishTombstones, fromState.coopWishTombstones);
    mergedMeta.coopWishClocks = mergeMaxMap(mergedMeta.coopWishClocks, fromState.coopWishClocks);
    mergedMeta.familyResetAt = Math.max(mergedMeta.familyResetAt, fromState.familyResetAt);
    for (var i = 0; i < MEMBER_IDS.length; i++) {
      var role = MEMBER_IDS[i];
      var mA = mergedMeta.members[role];
      var mB = fromState.members[role];
      mA.nameUpdatedAt = Math.max(mA.nameUpdatedAt, mB.nameUpdatedAt);
      mA.pinnedWishUpdatedAt = Math.max(mA.pinnedWishUpdatedAt, mB.pinnedWishUpdatedAt);
      mA.resetAt = Math.max(mA.resetAt, mB.resetAt);
      mA.cellClocks = mergeCellClocks(mA.cellClocks, mB.cellClocks, mA.resetAt);
      mA.historyTombstones = mergeMaxMap(mA.historyTombstones, mB.historyTombstones);
      mA.voucherTombstones = mergeMaxMap(mA.voucherTombstones, mB.voucherTombstones);
      mA.taskTombstones = mergeMaxMap(mA.taskTombstones, mB.taskTombstones);
      mA.wishTombstones = mergeMaxMap(mA.wishTombstones, mB.wishTombstones);
      mA.taskClocks = mergeMaxMap(mA.taskClocks, mB.taskClocks);
      mA.wishClocks = mergeMaxMap(mA.wishClocks, mB.wishClocks);
    }
    cloned._sync = mergedMeta;
    return cloned;
  }

  function buildMetaDocPayload(state, ts) {
    var sync = normalizeSyncMeta(state._sync);
    var kudos = (state.family && Array.isArray(state.family.kudos)) ? state.family.kudos : [];
    var coopWishes = (state.family && Array.isArray(state.family.coopWishes)) ? state.family.coopWishes : [];
    return {
      slot: 'meta',
      schemaVersion: 5,
      familyTitle: state.familyTitle || DEFAULT_FAMILY_TITLE,
      familyTitleUpdatedAt: sync.familyTitleUpdatedAt || 0,
      coopWishes: deepClone(coopWishes),
      coopWishClocks: deepClone(sync.coopWishClocks || {}),
      coopWishTombstones: deepClone(sync.coopWishTombstones || {}),
      kudosWall: deepClone(kudos),
      kudosTombstones: deepClone(sync.kudosTombstones || {}),
      resetAt: sync.familyResetAt || 0,
      updatedAt: ts,
      updatedBy: config.deviceId,
      summary: (state.familyTitle || DEFAULT_FAMILY_TITLE) + ' · ' + kudos.length + '条夸夸'
    };
  }

  function buildMemberDocPayload(state, role, ts) {
    var sync = normalizeSyncMeta(state._sync);
    var mMeta = sync.members[role] || emptyMemberMeta();
    var m = (state.members && state.members[role]) ? deepClone(state.members[role]) : null;
    if (!m) return null;
    return {
      slot: 'member_' + role,
      role: role,
      schemaVersion: 5,
      member: m,
      nameUpdatedAt: mMeta.nameUpdatedAt || 0,
      pinnedWishUpdatedAt: mMeta.pinnedWishUpdatedAt || 0,
      cellClocks: deepClone(mMeta.cellClocks || {}),
      historyTombstones: deepClone(mMeta.historyTombstones || {}),
      voucherTombstones: deepClone(mMeta.voucherTombstones || {}),
      taskTombstones: deepClone(mMeta.taskTombstones || {}),
      wishTombstones: deepClone(mMeta.wishTombstones || {}),
      taskClocks: deepClone(mMeta.taskClocks || {}),
      wishClocks: deepClone(mMeta.wishClocks || {}),
      resetAt: mMeta.resetAt || 0,
      updatedAt: ts,
      updatedBy: config.deviceId,
      summary: (m.name || role) + ' ' + (m.points || 0) + '★ / 累计' + (m.totalEarned || 0) + '★'
    };
  }

  function stripVoiceDataUrl(entry) {
    if (!entry || typeof entry !== 'object') return null;
    var copy = deepClone(entry);
    delete copy.dataUrl;
    return copy;
  }

  function buildVoicesDocPayload(ts) {
    var remoteCached = (cachedRemoteDocs[DOC_IDS.voices] && cachedRemoteDocs[DOC_IDS.voices].voices) || {};
    var voices = { kid: null, dad: null, mom: null };
    for (var i = 0; i < MEMBER_IDS.length; i++) {
      var r = MEMBER_IDS[i];
      var localMeta = persistedMeta.voices && persistedMeta.voices[r];
      var cachedEntry = remoteCached[r];
      var localTs = Number(localMeta && localMeta.updatedAt) || 0;
      var cachedTs = Number(cachedEntry && cachedEntry.updatedAt) || 0;
      if (localMeta && localTs >= cachedTs) {
        var merged = deepClone(localMeta);
        if (!merged.deletedAt && inlineVoiceDataUrls[r]) {
          merged.dataUrl = inlineVoiceDataUrls[r];
        } else if (!merged.deletedAt && !merged.dataUrl && cachedEntry && cachedEntry.dataUrl && cachedTs === localTs) {
          merged.dataUrl = cachedEntry.dataUrl;
        }
        voices[r] = merged;
      } else if (cachedEntry) {
        voices[r] = deepClone(cachedEntry);
      }
    }
    return {
      slot: 'voices',
      schemaVersion: 5,
      voices: voices,
      updatedAt: ts,
      updatedBy: config.deviceId
    };
  }

  function buildMergedSummary(state) {
    if (!state || !state.members) return '同步完成';
    var parts = [];
    for (var i = 0; i < MEMBER_IDS.length; i++) {
      var m = state.members[MEMBER_IDS[i]];
      if (m) parts.push((m.name || MEMBER_IDS[i]) + ' ' + (m.points || 0) + '★');
    }
    return parts.join(' · ') || '同步完成';
  }

  function payloadContentHash(doc) {
    if (!doc || typeof doc !== 'object') return '';
    var copy = deepClone(doc);
    delete copy._id;
    delete copy._openid;
    delete copy.updatedAt;
    delete copy.updatedBy;
    delete copy.summary;
    return stableStringify(copy);
  }

  function refreshSyncedHashesFromState(state) {
    if (!state) return;
    var metaDoc = buildMetaDocPayload(state, 0);
    lastSyncedHashes.meta = payloadContentHash(metaDoc);
    for (var i = 0; i < MEMBER_IDS.length; i++) {
      var r = MEMBER_IDS[i];
      var mDoc = buildMemberDocPayload(state, r, 0);
      if (mDoc) lastSyncedHashes['member_' + r] = payloadContentHash(mDoc);
    }
  }

  /* =========================================================
     9. 本地变更打标 API (stampTaskToggle / stampEntityMutation)
     ========================================================= */
  function stampTaskToggle(state, role, dateStr, taskId, checked) {
    if (!MEMBER_IDS.includes(role) || !dateStr || !taskId) return null;
    var ts = nowMs();
    var key = dateStr + '::' + taskId;
    var entry = { checked: Boolean(checked), ts: ts, by: config.deviceId };

    if (state && typeof state === 'object') {
      var sync = ensureStateSyncMeta(state);
      sync.members[role].cellClocks[key] = entry;
    }
    persistedMeta.members[role].cellClocks[key] = deepClone(entry);
    savePersistedMeta(persistedMeta);
    return entry;
  }

  function stampEntityMutation(state, role, kind, id, isDelete) {
    var ts = nowMs();
    var del = Boolean(isDelete);
    var k = String(kind || '').toLowerCase();
    var sync = (state && typeof state === 'object') ? ensureStateSyncMeta(state) : null;

    var applyToTarget = function (target) {
      if (k === 'familytitle' || k === 'title' || (k === 'meta' && String(id || '').toLowerCase() === 'familytitle')) {
        target.familyTitleUpdatedAt = ts;
        return;
      }
      if (k === 'kudos' || k === 'kudoswall') {
        if (del && id) target.kudosTombstones[id] = ts;
        return;
      }
      if (k === 'coop' || k === 'coopwish' || k === 'coopwishes') {
        if (id) {
          if (del) target.coopWishTombstones[id] = ts;
          else target.coopWishClocks[id] = ts;
        }
        return;
      }
      if (k === 'reset') {
        if (!role || role === 'all' || role === 'family') {
          target.familyResetAt = ts;
          for (var i = 0; i < MEMBER_IDS.length; i++) target.members[MEMBER_IDS[i]].resetAt = ts;
        } else if (MEMBER_IDS.includes(role)) {
          target.members[role].resetAt = ts;
        }
        return;
      }

      if (!MEMBER_IDS.includes(role)) return;
      var mm = target.members[role];

      if (k === 'name' || k === 'membername' || k === 'profile') {
        mm.nameUpdatedAt = ts;
      } else if (k === 'pinnedwish' || k === 'pinnedwishid') {
        mm.pinnedWishUpdatedAt = ts;
      } else if (k === 'task' || k === 'tasks') {
        if (id) {
          if (del) mm.taskTombstones[id] = ts;
          else mm.taskClocks[id] = ts;
        }
      } else if (k === 'wish' || k === 'wishes') {
        if (id) {
          if (del) mm.wishTombstones[id] = ts;
          else mm.wishClocks[id] = ts;
        }
      } else if (k === 'voucher' || k === 'vouchers') {
        if (id && del) mm.voucherTombstones[id] = ts;
      } else if (k === 'history' || k === 'log' || k === 'logs') {
        if (id && del) mm.historyTombstones[id] = ts;
      }
    };

    if (sync) applyToTarget(sync);
    applyToTarget(persistedMeta);
    savePersistedMeta(persistedMeta);

    if (!del && state && id) {
      if ((k === 'task' || k === 'tasks') && state.members && state.members[role]) {
        var t = (state.members[role].tasks || []).find(function (x) { return x.id === id; });
        if (t) t.updatedAt = ts;
      } else if ((k === 'wish' || k === 'wishes') && state.members && state.members[role]) {
        var w = (state.members[role].wishes || []).find(function (x) { return x.id === id; });
        if (w) w.updatedAt = ts;
      } else if ((k === 'coop' || k === 'coopwish' || k === 'coopwishes') && state.family) {
        var c = (state.family.coopWishes || []).find(function (x) { return x.id === id; });
        if (c) c.updatedAt = ts;
      }
    }

    return ts;
  }

  /* =========================================================
     10. IndexedDB 兜底读写（无外部 hook 时直写 anjunyan-voice-recordings）
     ========================================================= */
  function fallbackIdbOp(method, key, val) {
    return new Promise(function (resolve, reject) {
      if (!globalScope || !globalScope.indexedDB) {
        resolve(null);
        return;
      }
      var req = globalScope.indexedDB.open('anjunyan-voice-recordings', 1);
      req.onupgradeneeded = function () {
        if (!req.result.objectStoreNames.contains('clips')) {
          req.result.createObjectStore('clips');
        }
      };
      req.onerror = function () { reject(req.error || new Error('IndexedDB 打开失败')); };
      req.onsuccess = function () {
        var db = req.result;
        var tx = db.transaction('clips', method === 'get' ? 'readonly' : 'readwrite');
        var store = tx.objectStore('clips');
        var opReq = method === 'put' ? store.put(val, key) : store[method](key);
        var res;
        opReq.onsuccess = function () { res = opReq.result; };
        tx.oncomplete = function () { resolve(res); };
        tx.onerror = function () { reject(tx.error || opReq.error); };
      };
    });
  }

  /* =========================================================
     11. 数据库抽象层：PostgreSQL (app.rdb) 主路径 + 文档库兼容路径
     ========================================================= */
  function extractRowsOrDocs(res) {
    if (!res) return [];
    if (Array.isArray(res)) return res;
    if (Array.isArray(res.data)) return res.data;
    if (Array.isArray(res.docs)) return res.docs;
    return [];
  }

  function unwrapRdbError(res) {
    if (res && res.error) {
      var err = res.error;
      var msg = (typeof err === 'string') ? err : (err.message || err.details || err.hint || JSON.stringify(err));
      var e = new Error(msg);
      if (err.code) e.code = err.code;
      throw e;
    }
    return res;
  }

  async function writeSlotToCloud(slot, payload, ts) {
    var table = sanitizeTableName(config.collection || 'family_sync');
    var knownPrevTs = knownRemoteVersions[slot] ? (Number(knownRemoteVersions[slot].updatedAt) || 0) : 0;
    var effTs = Math.max(Number(ts) || nowMs(), knownPrevTs + 1);
    var clean = deepClone(payload);
    delete clean._id;
    delete clean._openid;
    clean.slot = slot;
    clean.updatedAt = effTs;
    clean.updatedBy = config.deviceId;

    if (dbMode === 'rdb' && cbRdb) {
      var row = {
        slot: slot,
        owner_uid: String(currentUid || config.username || 'family'),
        payload: clean,
        updated_at: effTs,
        updated_by: config.deviceId
      };
      var q = cbRdb.from(table).upsert(row, { onConflict: 'slot' });
      var res = (q && typeof q.select === 'function') ? await q.select() : await q;
      unwrapRdbError(res);
      knownRemoteVersions[slot] = { updatedAt: effTs, updatedBy: config.deviceId };
      lastLocalWriteAt[slot] = effTs;
      return res;
    }

    if (dbMode === 'doc' && cbDb) {
      var docId = DOC_IDS[slot];
      var docRef = cbDb.collection(table).doc(docId);
      var dRes = typeof docRef.set === 'function' ? await docRef.set(clean) : await docRef.update(clean);
      knownRemoteVersions[slot] = { updatedAt: effTs, updatedBy: config.deviceId };
      lastLocalWriteAt[slot] = effTs;
      return dRes;
    }

    throw new Error('云端数据库尚未初始化');
  }

  async function pullAllRemoteDocs() {
    var table = sanitizeTableName(config.collection || 'family_sync');

    if (dbMode === 'rdb' && cbRdb) {
      var res = unwrapRdbError(await cbRdb.from(table).select('slot, owner_uid, payload, updated_at, updated_by'));
      var rows = extractRowsOrDocs(res);
      var docs = [];
      for (var i = 0; i < rows.length; i++) {
        var r = rows[i];
        var doc = rdbRowToDoc(r);
        if (doc) {
          docs.push(doc);
          cachedRemoteDocs[doc._id] = deepClone(doc);
          knownRemoteVersions[r.slot] = {
            updatedAt: Number(r.updated_at) || 0,
            updatedBy: String(r.updated_by || '')
          };
        }
      }
      return docs;
    }

    if (dbMode === 'doc' && cbDb) {
      var dRes = await cbDb.collection(table).where({}).get();
      var list = extractRowsOrDocs(dRes);
      for (var j = 0; j < list.length; j++) {
        var d = list[j];
        if (d && d._id) cachedRemoteDocs[d._id] = deepClone(d);
      }
      return list;
    }

    return [];
  }

  async function pullSpecificRdbSlots(slots) {
    if (dbMode !== 'rdb' || !cbRdb || !slots || !slots.length) return [];
    var table = sanitizeTableName(config.collection || 'family_sync');
    var query = cbRdb.from(table).select('slot, owner_uid, payload, updated_at, updated_by');
    if (query && typeof query.in === 'function') {
      query = query.in('slot', slots);
    }
    var res = unwrapRdbError(await query);
    var rows = extractRowsOrDocs(res);
    var docs = [];
    for (var i = 0; i < rows.length; i++) {
      var r = rows[i];
      if (!r || !slots.includes(r.slot)) continue;
      var doc = rdbRowToDoc(r);
      if (doc) {
        docs.push(doc);
        cachedRemoteDocs[doc._id] = deepClone(doc);
        knownRemoteVersions[r.slot] = {
          updatedAt: Number(r.updated_at) || 0,
          updatedBy: String(r.updated_by || '')
        };
      }
    }
    return docs;
  }

  /* =========================================================
     12. 离线脏队列补传 & 远端合并回流
     ========================================================= */
  function markSlotDirty(slot) {
    if (!DOC_IDS[slot]) return;
    dirtyQueue.dirtySlots[slot] = nowMs();
    dirtyQueue.updatedAt = nowMs();
    saveDirtyQueue(dirtyQueue);
    emitStatus();
  }

  function clearSlotDirty(slot) {
    if (dirtyQueue.dirtySlots && Object.prototype.hasOwnProperty.call(dirtyQueue.dirtySlots, slot)) {
      delete dirtyQueue.dirtySlots[slot];
      dirtyQueue.updatedAt = nowMs();
      saveDirtyQueue(dirtyQueue);
      emitStatus();
    }
  }

  function schedulePushFlush(delayMs) {
    clearTimeout(pushTimer);
    if (!isConnected || !isOnlineNow()) return;
    pushTimer = setTimeout(function () {
      flushDirtyQueue().catch(function () {});
    }, typeof delayMs === 'number' ? delayMs : PUSH_DEBOUNCE_MS);
  }

  async function flushDirtyQueue() {
    if (!isConnected || dbMode === 'none' || !isOnlineNow()) {
      if (!isOnlineNow() && config.enabled) {
        emitStatus({
          phase: 'offline',
          label: '离线暂存',
          detail: '当前离线，修改已暂存本机，联网后自动补传'
        });
      }
      return { ok: false, message: isOnlineNow() ? '尚未连接云同步' : '当前离线，已暂存本机队列' };
    }
    var slots = Object.keys(dirtyQueue.dirtySlots || {});
    if (!slots.length) return { ok: true, message: '已是最新状态' };

    if (isSyncing) {
      schedulePushFlush(350);
      return { ok: true, message: '同步任务排队中' };
    }
    isSyncing = true;
    emitStatus({ phase: 'syncing', label: '同步中…', detail: '正在推送本机变更至腾讯云' });

    try {
      var localState = getLocalStateWithMeta();
      for (var i = 0; i < slots.length; i++) {
        var slot = slots[i];
        var docId = DOC_IDS[slot];
        if (!docId) {
          clearSlotDirty(slot);
          continue;
        }
        var ts = nowMs();
        var payload = null;
        if (slot === 'voices') {
          payload = buildVoicesDocPayload(ts);
        } else if (localState) {
          if (slot === 'meta') {
            payload = buildMetaDocPayload(localState, ts);
          } else if (slot.indexOf('member_') === 0) {
            payload = buildMemberDocPayload(localState, slot.slice(7), ts);
          }
        }
        if (!payload) {
          clearSlotDirty(slot);
          continue;
        }

        await writeSlotToCloud(slot, payload, ts);
        var withId = deepClone(payload);
        withId._id = docId;
        cachedRemoteDocs[docId] = withId;
        lastSyncedHashes[slot] = payloadContentHash(payload);
        clearSlotDirty(slot);
      }

      var doneTs = nowMs();
      emitStatus({
        phase: 'online',
        label: '已实时同步',
        detail: status.realtimeMode === 'poll' ? '前台 2.5 秒智能同步运行中' : '云端实时同步已连通',
        lastSyncAt: doneTs
      });
      return { ok: true, message: '云端同步完成' };
    } catch (err) {
      var errMsg = err && err.message ? err.message : String(err);
      emitStatus({
        phase: isOnlineNow() ? 'error' : 'offline',
        label: isOnlineNow() ? '同步异常' : '离线暂存',
        detail: isOnlineNow() ? ('推送遇波动（已保留补传队列）：' + errMsg) : '当前离线，修改已暂存本机'
      });
      return { ok: false, message: errMsg };
    } finally {
      isSyncing = false;
    }
  }

  async function processIncomingDocs(docs, source) {
    if (!Array.isArray(docs) || !docs.length) return;
    var remoteList = [];
    var voicesDoc = null;

    for (var i = 0; i < docs.length; i++) {
      var d = docs[i];
      if (!d || typeof d !== 'object') continue;
      if (d._id) cachedRemoteDocs[d._id] = deepClone(d);
      if (d._id === DOC_IDS.voices || d.slot === 'voices') {
        voicesDoc = d;
      } else {
        remoteList.push(d);
      }
    }

    if (remoteList.length) {
      var localState = getLocalStateWithMeta();
      if (localState) {
        var beforeHash = {};
        beforeHash.meta = payloadContentHash(buildMetaDocPayload(localState, 0));
        for (var m = 0; m < MEMBER_IDS.length; m++) {
          var role = MEMBER_IDS[m];
          beforeHash['member_' + role] = payloadContentHash(buildMemberDocPayload(localState, role, 0));
        }

        var merged = mergeStates(localState, remoteList);

        persistedMeta = normalizeSyncMeta(Object.assign({}, merged._sync, { voices: persistedMeta.voices }));
        savePersistedMeta(persistedMeta);

        var changedSlots = [];
        var needPushBack = [];
        var rMap = indexRemoteDocs(remoteList);

        var mergedMetaPayload = buildMetaDocPayload(merged, 0);
        var mergedMetaHash = payloadContentHash(mergedMetaPayload);
        if (mergedMetaHash !== beforeHash.meta) changedSlots.push('meta');
        if (rMap.meta) {
          var remoteMetaHash = payloadContentHash(rMap.meta);
          if (mergedMetaHash !== remoteMetaHash) needPushBack.push('meta');
          else lastSyncedHashes.meta = mergedMetaHash;
        }

        for (var j = 0; j < MEMBER_IDS.length; j++) {
          var mr = MEMBER_IDS[j];
          var slotKey = 'member_' + mr;
          var mergedMPayload = buildMemberDocPayload(merged, mr, 0);
          var mergedMHash = payloadContentHash(mergedMPayload);
          if (mergedMHash !== beforeHash[slotKey]) changedSlots.push(slotKey);
          if (rMap[mr]) {
            var remoteMHash = payloadContentHash(rMap[mr]);
            if (mergedMHash !== remoteMHash) needPushBack.push(slotKey);
            else lastSyncedHashes[slotKey] = mergedMHash;
          }
        }

        if (changedSlots.length && hooks && typeof hooks.applyMergedState === 'function') {
          applyingRemote = true;
          try {
            hooks.applyMergedState(merged, {
              source: source || 'remote',
              changedSlots: changedSlots
            });
          } finally {
            applyingRemote = false;
          }
        }

        if (needPushBack.length) {
          for (var pb = 0; pb < needPushBack.length; pb++) {
            markSlotDirty(needPushBack[pb]);
          }
          schedulePushFlush(120);
        }
      }
    }

    if (voicesDoc) {
      await handleRemoteVoicesDoc(voicesDoc).catch(function () {});
    }

    emitStatus({
      phase: 'online',
      label: '已实时同步',
      detail: status.realtimeMode === 'poll' ? '前台 2.5 秒智能同步运行中' : '云端实时同步已连通',
      lastSyncAt: nowMs()
    });
  }

  /* =========================================================
     13. 实时监听 + 免费体验版 2.5s 前台智能轻轮询双模
     ========================================================= */
  function stopSmartPoll() {
    smartPollActive = false;
    if (smartPollTimer) {
      clearInterval(smartPollTimer);
      smartPollTimer = null;
    }
  }

  async function runSmartPollTick() {
    if (!isConnected || dbMode !== 'rdb' || !cbRdb) return;
    if (!isOnlineNow() || !isPageVisibleNow()) return;
    if (pollInFlight || isSyncing) return;

    pollInFlight = true;
    try {
      var table = sanitizeTableName(config.collection || 'family_sync');
      var res = unwrapRdbError(await cbRdb.from(table).select('slot, updated_at, updated_by'));
      var rows = extractRowsOrDocs(res);
      var changedSlots = [];

      for (var i = 0; i < rows.length; i++) {
        var r = rows[i];
        if (!r || !r.slot) continue;
        var rTs = Number(r.updated_at) || 0;
        var rBy = String(r.updated_by || '');
        var known = knownRemoteVersions[r.slot];
        var knownTs = known ? known.updatedAt : 0;
        var localWriteTs = lastLocalWriteAt[r.slot] || 0;

        /* 只要远端版本与已知版本不同（兼容双机轻微时钟偏差）且不是本机刚写入的版本，即拉取完整 payload */
        var isDifferentVersion = !known || rTs !== knownTs || rBy !== known.updatedBy;
        var isOwnEcho = (rBy === config.deviceId && rTs <= localWriteTs);
        if (isDifferentVersion && !isOwnEcho) {
          changedSlots.push(r.slot);
        }
      }

      if (changedSlots.length > 0) {
        var fullDocs = await pullSpecificRdbSlots(changedSlots);
        if (fullDocs.length > 0) {
          await processIncomingDocs(fullDocs, 'poll');
        }
      }
    } catch (e) {
      /* 轻轮询偶发波动静默跳过，下个周期重试 */
    } finally {
      pollInFlight = false;
    }
  }

  function cleanupRealtimeChannelSilently() {
    var ch = cbRealtimeChannel;
    cbRealtimeChannel = null;
    if (!ch) return;
    try {
      if (typeof ch.unsubscribe === 'function') {
        Promise.resolve(ch.unsubscribe()).catch(function () {});
      } else if (cbApp && typeof cbApp.realtime === 'function') {
        var rt = cbApp.realtime();
        if (rt && typeof rt.removeChannel === 'function') {
          Promise.resolve(rt.removeChannel(ch)).catch(function () {});
        }
      }
    } catch (e) {}
  }

  function startSmartPoll(detailText) {
    stopSmartPoll();
    if (!isConnected || dbMode !== 'rdb') return;
    smartPollActive = true;
    emitStatus({
      phase: isOnlineNow() ? 'online' : 'offline',
      realtimeMode: 'poll',
      label: isOnlineNow() ? '已实时同步' : '离线暂存',
      detail: detailText || '自动实时同步已开启（前台 2.5 秒轻量同步，切后台自动暂停）'
    });
    if (isPageVisibleNow() && isOnlineNow()) {
      smartPollTimer = setInterval(function () {
        runSmartPollTick();
      }, SMART_POLL_INTERVAL_MS);
    }
  }

  async function stopAllListeners() {
    clearTimeout(cbRealtimeFallbackTimer);
    cbRealtimeFallbackTimer = null;
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
    stopSmartPoll();

    if (cbRealtimeChannel) {
      try {
        if (typeof cbRealtimeChannel.unsubscribe === 'function') {
          await cbRealtimeChannel.unsubscribe();
        } else if (cbApp && typeof cbApp.realtime === 'function') {
          var rt = cbApp.realtime();
          if (rt && typeof rt.removeChannel === 'function') {
            await rt.removeChannel(cbRealtimeChannel);
          }
        }
      } catch (e) {}
      cbRealtimeChannel = null;
    }

    if (cbWatcher && typeof cbWatcher.close === 'function') {
      try { await cbWatcher.close(); } catch (e) {}
    }
    cbWatcher = null;
  }

  function handleRdbRealtimeChange(change) {
    if (!change || typeof change !== 'object') return;
    var row = change.new || change.record || (change.payload && change.payload.new) || (change.slot ? change : null);
    if (!row || !row.slot) {
      runSmartPollTick();
      return;
    }
    var rTs = Number(row.updated_at) || 0;
    var rBy = String(row.updated_by || '');
    var localWriteTs = lastLocalWriteAt[row.slot] || 0;
    if (rBy === config.deviceId && rTs <= localWriteTs) return;

    knownRemoteVersions[row.slot] = { updatedAt: rTs, updatedBy: rBy };
    if (row.payload && typeof row.payload === 'object') {
      var doc = rdbRowToDoc(row);
      if (doc) processIncomingDocs([doc], 'realtime').catch(function () {});
    } else {
      pullSpecificRdbSlots([row.slot])
        .then(function (docs) { if (docs.length) return processIncomingDocs(docs, 'realtime'); })
        .catch(function () {});
    }
  }

  function startLiveListener() {
    if (!isConnected) return;
    var table = sanitizeTableName(config.collection || 'family_sync');

    /* 路径 A：PostgreSQL (app.rdb) -> 优先 Realtime，个人版/不可用时静默零报错降级 2.5s 前台智能轮询 */
    if (dbMode === 'rdb') {
      if (cbApp && typeof cbApp.realtime === 'function') {
        try {
          var rt = cbApp.realtime();
          if (rt && typeof rt.channel === 'function') {
            var subscribed = false;
            var fallenBack = false;
            var fallbackToSmartPoll = function () {
              if (fallenBack || !isConnected || dbMode !== 'rdb') return;
              fallenBack = true;
              subscribed = false;
              clearTimeout(cbRealtimeFallbackTimer);
              cbRealtimeFallbackTimer = null;
              cleanupRealtimeChannelSilently();
              startSmartPoll('自动实时同步已开启（前台 2.5 秒轻量同步，切后台自动暂停）');
            };

            var ch = rt.channel(table + ':' + String(currentUid || 'family'));
            if (ch && typeof ch.on === 'function') {
              ch = ch.on(
                'postgres_changes',
                { event: '*', schema: 'public', table: table },
                function (change) { handleRdbRealtimeChange(change); }
              );
            }
            cbRealtimeChannel = ch;

            /* 个人版微型规格 PostgreSQL 未开通 Realtime 时，超时静默切换至 2.5s 智能轮询 */
            clearTimeout(cbRealtimeFallbackTimer);
            cbRealtimeFallbackTimer = setTimeout(function () {
              if (!subscribed && isConnected && dbMode === 'rdb') {
                fallbackToSmartPoll();
              }
            }, REALTIME_FALLBACK_TIMEOUT_MS);

            if (ch && typeof ch.subscribe === 'function') {
              var subRet = ch.subscribe(function (subStatus, err) {
                if (fallenBack) return;
                if (subStatus === 'SUBSCRIBED') {
                  subscribed = true;
                  clearTimeout(cbRealtimeFallbackTimer);
                  cbRealtimeFallbackTimer = null;
                  stopSmartPoll();
                  emitStatus({
                    phase: 'online',
                    realtimeMode: 'websocket',
                    label: '已实时同步',
                    detail: 'WebSocket 实时通道已连通'
                  });
                } else if (subStatus === 'CHANNEL_ERROR' || subStatus === 'TIMED_OUT' || subStatus === 'CLOSED' || err) {
                  fallbackToSmartPoll();
                }
              });
              if (subRet && typeof subRet.catch === 'function') {
                subRet.catch(function () { fallbackToSmartPoll(); });
              }
              return;
            }
          }
        } catch (e) {
          /* 静默吞掉 Realtime 不可用异常，绝不报红或阻塞，直接降级智能轮询 */
          cleanupRealtimeChannelSilently();
        }
      }
      startSmartPoll('自动实时同步已开启（前台 2.5 秒轻量同步，切后台自动暂停）');
      return;
    }

    /* 路径 B：兼容旧版文档型数据库 (app.database) 单连接 .watch() */
    if (dbMode === 'doc' && cbDb) {
      if (cbWatcher && typeof cbWatcher.close === 'function') {
        try { cbWatcher.close(); } catch (e) {}
      }
      try {
        cbWatcher = cbDb.collection(table).where({}).watch({
          onChange: function (snapshot) {
            reconnectAttempts = 0;
            var docs = extractRowsOrDocs(snapshot);
            if (docs.length) {
              processIncomingDocs(docs, 'watch').catch(function () {});
            }
          },
          onError: function (err) {
            emitStatus({
              phase: isOnlineNow() ? 'connecting' : 'offline',
              realtimeMode: 'none',
              label: isOnlineNow() ? '重连中…' : '离线暂存',
              detail: isOnlineNow() ? ('实时通道重连中：' + (err && err.message ? err.message : '网络波动')) : '当前离线，联网后自动重连'
            });
            scheduleDocWatchReconnect();
          }
        });
        emitStatus({
          phase: 'online',
          realtimeMode: 'websocket',
          label: '已实时同步',
          detail: '文档库实时监听已连通'
        });
      } catch (err) {
        emitStatus({
          phase: 'error',
          realtimeMode: 'none',
          label: '监听异常',
          detail: err && err.message ? err.message : String(err)
        });
        scheduleDocWatchReconnect();
      }
    }
  }

  function scheduleDocWatchReconnect() {
    clearTimeout(reconnectTimer);
    if (!config.enabled || !isConnected || dbMode !== 'doc' || !isOnlineNow()) return;
    var delay = Math.min(30000, 1500 * Math.pow(2, Math.min(reconnectAttempts, 4)));
    reconnectAttempts++;
    reconnectTimer = setTimeout(function () {
      if (config.enabled && isConnected && dbMode === 'doc' && isOnlineNow()) {
        startLiveListener();
        flushDirtyQueue().catch(function () {});
      }
    }, delay);
  }

  /* =========================================================
     14. 跨手机真人语音云同步 (≤1.5MB 直存 family_sync 零 CORS + 大文件 Cloud Storage 兜底)
     ========================================================= */
  function mimeToExt(mime) {
    var m = String(mime || '').toLowerCase();
    if (m.indexOf('mp4') >= 0 || m.indexOf('m4a') >= 0) return 'm4a';
    if (m.indexOf('mpeg') >= 0 || m.indexOf('mp3') >= 0) return 'mp3';
    if (m.indexOf('wav') >= 0) return 'wav';
    if (m.indexOf('ogg') >= 0) return 'ogg';
    if (m.indexOf('aac') >= 0) return 'aac';
    return 'webm';
  }

  function blobToDataUrl(blob, fallbackMime) {
    var mime = (blob && blob.type) || fallbackMime || 'audio/webm';
    if (typeof FileReader === 'function') {
      return new Promise(function (resolve, reject) {
        try {
          var reader = new FileReader();
          reader.onload = function () {
            var res = typeof reader.result === 'string' ? reader.result : '';
            if (!res) reject(new Error('语音编码为空'));
            else resolve(res);
          };
          reader.onerror = function () { reject(reader.error || new Error('语音编码失败')); };
          reader.readAsDataURL(blob);
        } catch (e) {
          reject(e);
        }
      });
    }
    if (blob && typeof blob.arrayBuffer === 'function') {
      return blob.arrayBuffer().then(function (buf) {
        var bytes = new Uint8Array(buf);
        var b64;
        if (typeof Buffer !== 'undefined' && typeof btoa !== 'function') {
          b64 = Buffer.from(bytes).toString('base64');
        } else {
          var bin = '';
          for (var i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
          b64 = btoa(bin);
        }
        return 'data:' + mime + ';base64,' + b64;
      });
    }
    return Promise.reject(new Error('当前环境不支持语音编码'));
  }

  function dataUrlToBlob(dataUrl, fallbackMime) {
    var str = String(dataUrl || '');
    var commaIdx = str.indexOf(',');
    if (commaIdx < 0) return null;
    var header = str.slice(0, commaIdx);
    var b64 = str.slice(commaIdx + 1);
    var mimeMatch = header.match(/^data:([^;]+)/i);
    var mime = (mimeMatch && mimeMatch[1]) || fallbackMime || 'audio/webm';
    var bytes;
    if (typeof Buffer !== 'undefined' && typeof atob !== 'function') {
      bytes = new Uint8Array(Buffer.from(b64, 'base64'));
    } else {
      var bin = atob(b64);
      bytes = new Uint8Array(bin.length);
      for (var i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    }
    if (typeof Blob === 'function') {
      return new Blob([bytes], { type: mime });
    }
    return { size: bytes.length, type: mime, bytes: bytes };
  }

  async function syncVoiceUpload(role, blob, mimeType) {
    if (!MEMBER_IDS.includes(role) || !blob) {
      return { ok: false, message: '参数无效，跳过语音上传' };
    }
    if (config.voiceSync === false) {
      return { ok: false, message: '已关闭跨手机语音同步' };
    }
    if (!isConnected || !cbApp || !isOnlineNow()) {
      return { ok: false, message: '当前未连接云同步或处于离线状态' };
    }

    try {
      var actualMime = mimeType || blob.type || 'audio/webm';
      var sizeBytes = Number(blob.size) || 0;
      var ts = nowMs();
      var oldFileID = persistedMeta.voices && persistedMeta.voices[role] && persistedMeta.voices[role].fileID;

      /* 主路径（零 COS / 零 CORS）：≤ 1.5MB 鼓励语音直接转 Base64 dataUrl 写入 public.family_sync (slot='voices') */
      if (sizeBytes > 0 && sizeBytes <= INLINE_VOICE_MAX_BYTES) {
        var dataUrl = await blobToDataUrl(blob, actualMime);
        inlineVoiceDataUrls[role] = dataUrl;
        persistedMeta.voices[role] = {
          storage: 'inline',
          fileID: null,
          mimeType: actualMime,
          updatedAt: ts,
          sizeBytes: sizeBytes,
          by: config.deviceId,
          deletedAt: null
        };
        savePersistedMeta(persistedMeta);

        var inlineVoicesPayload = buildVoicesDocPayload(ts);
        await writeSlotToCloud('voices', inlineVoicesPayload, ts);
        cachedRemoteDocs[DOC_IDS.voices] = Object.assign({ _id: DOC_IDS.voices }, inlineVoicesPayload);

        if (oldFileID && typeof cbApp.deleteFile === 'function') {
          cbApp.deleteFile({ fileList: [oldFileID] }).catch(function () {});
        }

        if (hooks && typeof hooks.onVoiceSynced === 'function') {
          try { hooks.onVoiceSynced(role, 'uploaded', deepClone(persistedMeta.voices[role])); } catch (e) {}
        }

        return { ok: true, storage: 'inline', message: '专属真人语音已直存云端并同步给家人' };
      }

      /* 大文件兜底路径（> 1.5MB）：尝试 Cloud Storage uploadFile */
      if (typeof cbApp.uploadFile !== 'function') {
        return { ok: false, message: '语音文件超过 1.5MB，请录制 30 秒内语音或压缩后上传' };
      }
      var ext = mimeToExt(actualMime);
      var safeUid = String(currentUid || config.username || 'family').replace(/[^a-zA-Z0-9_-]/g, '_');
      var cloudPath = 'family-voices/' + safeUid + '/' + role + '-' + ts + '.' + ext;

      var fileToUpload = blob;
      if (typeof File === 'function' && !(blob instanceof File)) {
        try {
          fileToUpload = new File([blob], role + '-' + ts + '.' + ext, { type: actualMime });
        } catch (e) {
          fileToUpload = blob;
        }
      }

      var res = await cbApp.uploadFile({ cloudPath: cloudPath, filePath: fileToUpload });
      var fileID = res && (res.fileID || res.fileId);
      if (!fileID) throw new Error('语音上传未返回有效的云端 fileID');

      inlineVoiceDataUrls[role] = null;
      persistedMeta.voices[role] = {
        storage: 'cloud_storage',
        fileID: fileID,
        mimeType: actualMime,
        updatedAt: ts,
        sizeBytes: sizeBytes,
        by: config.deviceId,
        deletedAt: null
      };
      savePersistedMeta(persistedMeta);

      var voicesPayload = buildVoicesDocPayload(ts);
      await writeSlotToCloud('voices', voicesPayload, ts);
      cachedRemoteDocs[DOC_IDS.voices] = Object.assign({ _id: DOC_IDS.voices }, voicesPayload);

      if (oldFileID && oldFileID !== fileID && typeof cbApp.deleteFile === 'function') {
        cbApp.deleteFile({ fileList: [oldFileID] }).catch(function () {});
      }

      if (hooks && typeof hooks.onVoiceSynced === 'function') {
        try { hooks.onVoiceSynced(role, 'uploaded', deepClone(persistedMeta.voices[role])); } catch (e) {}
      }

      return { ok: true, storage: 'cloud_storage', fileID: fileID, message: '专属真人语音已同步到云端' };
    } catch (err) {
      return { ok: false, message: err && err.message ? err.message : String(err) };
    }
  }

  async function syncVoiceDelete(role) {
    if (!MEMBER_IDS.includes(role)) {
      return { ok: false, message: '成员角色无效' };
    }
    var ts = nowMs();
    var oldFileID = persistedMeta.voices && persistedMeta.voices[role] && persistedMeta.voices[role].fileID;
    inlineVoiceDataUrls[role] = null;
    persistedMeta.voices[role] = {
      storage: 'none',
      fileID: null,
      mimeType: '',
      updatedAt: ts,
      sizeBytes: 0,
      by: config.deviceId,
      deletedAt: ts
    };
    savePersistedMeta(persistedMeta);

    if (config.voiceSync === false || !isConnected || !cbApp || !isOnlineNow()) {
      markSlotDirty('voices');
      return { ok: true, message: '已标记删除，联网后同步清理云端语音' };
    }

    try {
      if (oldFileID && typeof cbApp.deleteFile === 'function') {
        try { await cbApp.deleteFile({ fileList: [oldFileID] }); } catch (e) {}
      }
      var voicesPayload = buildVoicesDocPayload(ts);
      await writeSlotToCloud('voices', voicesPayload, ts);
      cachedRemoteDocs[DOC_IDS.voices] = Object.assign({ _id: DOC_IDS.voices }, voicesPayload);
      clearSlotDirty('voices');

      if (hooks && typeof hooks.onVoiceSynced === 'function') {
        try { hooks.onVoiceSynced(role, 'deleted', deepClone(persistedMeta.voices[role])); } catch (e) {}
      }
      return { ok: true, message: '云端真人语音已同步删除' };
    } catch (err) {
      return { ok: false, message: err && err.message ? err.message : String(err) };
    }
  }

  async function handleRemoteVoicesDoc(doc) {
    if (!doc || !doc.voices || config.voiceSync === false) return;
    var fetchImpl = (hooks && typeof hooks.fetch === 'function') ? hooks.fetch : (globalScope && globalScope.fetch);

    for (var i = 0; i < MEMBER_IDS.length; i++) {
      var role = MEMBER_IDS[i];
      var remote = doc.voices[role];
      if (!remote || typeof remote !== 'object') continue;
      if (remote.dataUrl && !remote.deletedAt) {
        inlineVoiceDataUrls[role] = remote.dataUrl;
      } else if (remote.deletedAt) {
        inlineVoiceDataUrls[role] = null;
      }

      var local = persistedMeta.voices && persistedMeta.voices[role];
      var remoteTs = Number(remote.updatedAt) || 0;
      var localTs = Number(local && local.updatedAt) || 0;

      if (remoteTs <= localTs || remote.by === config.deviceId) continue;

      if (!remote.deletedAt && (remote.dataUrl || remote.fileID)) {
        try {
          var blob = null;
          if (typeof remote.dataUrl === 'string' && remote.dataUrl.indexOf('data:') === 0) {
            /* 零 CORS 直解 Base64 dataUrl */
            blob = dataUrlToBlob(remote.dataUrl, remote.mimeType);
          } else if (remote.fileID && cbApp && typeof cbApp.getTempFileURL === 'function') {
            /* 兼容旧版 / 大文件 Cloud Storage fileID */
            var tempRes = await cbApp.getTempFileURL({ fileList: [remote.fileID] });
            var item = tempRes && tempRes.fileList && tempRes.fileList[0];
            var url = item && (item.tempFileURL || item.download_url);
            if (item && item.blob) {
              blob = item.blob;
            } else if (url && typeof fetchImpl === 'function') {
              var resp = await fetchImpl(url);
              if (resp && resp.ok) blob = await resp.blob();
            }
          }
          if (!blob) continue;

          var lightMeta = stripVoiceDataUrl(remote);
          if (hooks && typeof hooks.saveLocalVoiceBlob === 'function') {
            await hooks.saveLocalVoiceBlob(role, blob, deepClone(lightMeta));
          } else {
            await fallbackIdbOp('put', role, blob);
          }
          persistedMeta.voices[role] = lightMeta;
          savePersistedMeta(persistedMeta);
          if (hooks && typeof hooks.onVoiceSynced === 'function') {
            try { hooks.onVoiceSynced(role, 'downloaded', deepClone(lightMeta)); } catch (e) {}
          }
        } catch (e) {}
      } else if (remote.deletedAt) {
        try {
          var delMeta = stripVoiceDataUrl(remote);
          if (hooks && typeof hooks.deleteLocalVoiceBlob === 'function') {
            await hooks.deleteLocalVoiceBlob(role);
          } else {
            await fallbackIdbOp('delete', role);
          }
          persistedMeta.voices[role] = delMeta;
          savePersistedMeta(persistedMeta);
          if (hooks && typeof hooks.onVoiceSynced === 'function') {
            try { hooks.onVoiceSynced(role, 'deleted', deepClone(delMeta)); } catch (e) {}
          }
        } catch (e) {}
      }
    }
  }

  /* =========================================================
     15. 一键绑定链接与 #cloud= 解析
     ========================================================= */
  function buildShareBindingUrl(opts) {
    var o = opts || {};
    var targetRole = SEAT_IDS.includes(o.targetRole) ? o.targetRole : 'mom';
    var roleLabel = targetRole === 'mom'
      ? '妈妈的手机'
      : (targetRole === 'dad' ? '爸爸的手机' : (targetRole === 'family' ? '全家福入口' : '家庭设备'));

    var base = o.baseUrl;
    if (!base && globalScope && globalScope.location) {
      base = globalScope.location.origin + globalScope.location.pathname;
    }
    var cleanBase = String(base || '').split('#')[0].split('?')[0];

    var pwd = o.includePassword ? String(o.passwordOverride || sessionPassword || '') : '';
    var payload = {
      v: 5,
      envId: config.envId || DEFAULT_CONFIG.envId,
      username: config.username || DEFAULT_CONFIG.username,
      deviceLabel: roleLabel
    };
    if ((config.region || DEFAULT_CONFIG.region) !== DEFAULT_CONFIG.region) {
      payload.region = config.region;
    }
    if ((config.collection || DEFAULT_CONFIG.collection) !== DEFAULT_CONFIG.collection) {
      payload.collection = config.collection;
    }
    if (config.voiceSync === false) {
      payload.voiceSync = false;
    }
    /* 当使用预置默认环境的 Publishable Key 时省略超长 JWT，保持二维码低密度极速扫码 */
    var isDefaultKey = payload.envId === DEFAULT_CONFIG.envId &&
      (!config.accessKey || config.accessKey === DEFAULT_CONFIG.accessKey);
    if (!isDefaultKey && config.accessKey) {
      payload.accessKey = config.accessKey;
    }
    if (pwd) {
      payload.password = pwd;
    }

    var encoded = base64UrlEncode(JSON.stringify(payload));
    var url = cleanBase + '?role=' + encodeURIComponent(targetRole) + '#cloud=' + encoded;

    return {
      url: url,
      hasAutoLogin: Boolean(o.includePassword && pwd),
      roleLabel: roleLabel
    };
  }

  function parseBindingHash(hashStr) {
    var h = String(hashStr || '');
    var m = h.match(/#?cloud=([A-Za-z0-9_-]+)/);
    if (!m) return null;
    try {
      var decoded = JSON.parse(base64UrlDecode(m[1]));
      if (!decoded || typeof decoded !== 'object' || !decoded.envId) return null;
      return decoded;
    } catch (e) {
      return null;
    }
  }

  function parsePreferredRoleFromSearch(searchStr) {
    var s = String(searchStr || '');
    var m = s.match(/[?&]role=([a-zA-Z0-9_-]+)/);
    if (m && SEAT_IDS.includes(m[1])) return m[1];
    return null;
  }

  /* =========================================================
     16. 公开生命周期与控制 API（与 Worker 2 冻结契约一字不差）
     ========================================================= */
  function extractUidFromAuthResult(res, fallback) {
    if (!res || typeof res !== 'object') return fallback || null;
    return (
      (res.user && (res.user.uid || res.user.id)) ||
      (res.data && res.data.user && (res.data.user.uid || res.data.user.id)) ||
      (res.data && res.data.session && res.data.session.user && (res.data.session.user.uid || res.data.session.user.id)) ||
      res.uid ||
      fallback ||
      null
    );
  }

  async function connect(params) {
    var p = params || {};
    var isSilent = Boolean(p.silent);

    var mergedCfg = sanitizeConfig({
      envId: p.envId !== undefined ? p.envId : config.envId,
      region: p.region !== undefined ? p.region : config.region,
      accessKey: p.accessKey !== undefined ? p.accessKey : config.accessKey,
      collection: p.collection !== undefined ? p.collection : config.collection,
      username: p.username !== undefined ? p.username : config.username,
      voiceSync: p.voiceSync !== undefined ? p.voiceSync : config.voiceSync,
      deviceId: config.deviceId,
      deviceLabel: p.deviceLabel !== undefined ? p.deviceLabel : config.deviceLabel,
      enabled: true
    }, config.deviceId);

    if (!mergedCfg.envId) {
      var noEnvMsg = '请先填写腾讯云开发环境 ID（envId）';
      emitStatus({ phase: 'error', realtimeMode: 'none', label: '配置未完成', detail: noEnvMsg });
      return { ok: false, code: 'INVALID_CONFIG', message: noEnvMsg };
    }

    config = saveConfig(mergedCfg);
    emitStatus({
      phase: 'connecting',
      realtimeMode: 'none',
      label: '连接中…',
      detail: '正在连接腾讯云开发并校验登录态'
    });

    try {
      await stopAllListeners();
      var sdk = await loadCloudBaseSdk();
      cbApp = sdk.init({
        env: config.envId,
        region: config.region || 'ap-shanghai',
        accessKey: config.accessKey || undefined
      });
      cbAuth = cbApp.auth();

      if (typeof cbApp.rdb === 'function') {
        cbRdb = cbApp.rdb();
        cbDb = null;
        dbMode = 'rdb';
      } else if (typeof cbApp.database === 'function') {
        cbDb = cbApp.database();
        cbRdb = null;
        dbMode = 'doc';
      } else {
        throw new Error('腾讯云开发 SDK 缺少数据库接口（app.rdb / app.database）');
      }

      var password = typeof p.password === 'string' && p.password.length > 0 ? p.password : '';
      var loginState = null;

      if (password && config.username) {
        var signInRes = await cbAuth.signIn({ username: config.username, password: password });
        if (signInRes && signInRes.error) {
          throw new Error(signInRes.error.message || signInRes.error.error_description || '家庭账号或密码不正确');
        }
        sessionPassword = password; /* 仅存内存 */
        loginState = (typeof cbAuth.getLoginState === 'function') ? await cbAuth.getLoginState() : signInRes;
        if (!loginState) loginState = signInRes || { user: { uid: config.username } };
      } else {
        loginState = (typeof cbAuth.getLoginState === 'function') ? await cbAuth.getLoginState() : null;
        if (!loginState) {
          var needMsg = isSilent
            ? '云端登录态已过期，请重新输入家庭密码恢复同步'
            : '请输入家庭账号与密码完成登录';
          isConnected = false;
          currentUid = null;
          emitStatus({
            phase: 'error',
            realtimeMode: 'none',
            label: '需要验证密码',
            detail: needMsg
          });
          return { ok: false, code: 'NEED_PASSWORD', message: needMsg };
        }
      }

      currentUid = extractUidFromAuthResult(loginState, config.username || 'family');
      isConnected = true;

      /* 初次同步：拉取云端 5 分区 -> 本地合并 -> 若云端缺失或有增量则上推 */
      var remoteDocs = await pullAllRemoteDocs();
      if (remoteDocs.length > 0) {
        await processIncomingDocs(remoteDocs, 'initial_pull');
      }

      var rMap = indexRemoteDocs(remoteDocs);
      if (!rMap.meta) markSlotDirty('meta');
      for (var i = 0; i < MEMBER_IDS.length; i++) {
        var r = MEMBER_IDS[i];
        if (!rMap[r]) markSlotDirty('member_' + r);
      }

      var curState = getLocalStateWithMeta();
      if (curState && !Object.keys(dirtyQueue.dirtySlots || {}).length) {
        refreshSyncedHashesFromState(curState);
      }

      /* 启动实时监听 / 智能轻轮询 */
      startLiveListener();

      /* 补传待推送队列 */
      if (Object.keys(dirtyQueue.dirtySlots || {}).length > 0) {
        var flushRes = await flushDirtyQueue();
        if (!flushRes.ok) {
          return { ok: false, code: 'SYNC_FAILED', message: flushRes.message || '初次上云失败' };
        }
      } else {
        emitStatus({
          phase: 'online',
          label: '已实时同步',
          detail: status.realtimeMode === 'poll' ? '前台 2.5 秒智能同步运行中' : '云端实时同步已连通',
          lastSyncAt: nowMs()
        });
      }

      var latestState = getLocalStateWithMeta();
      return {
        ok: true,
        uid: currentUid,
        realtimeMode: status.realtimeMode,
        mergedSummary: buildMergedSummary(latestState),
        message: '云同步已连通'
      };
    } catch (err) {
      var errMsg = err && err.message ? err.message : String(err);
      var errCode = (err && err.code) ? String(err.code) : 'CONNECT_ERROR';
      isConnected = false;
      emitStatus({
        phase: isOnlineNow() ? 'error' : 'offline',
        realtimeMode: 'none',
        label: isOnlineNow() ? '连接失败' : '当前离线',
        detail: errMsg
      });
      return { ok: false, code: errCode, message: errMsg };
    }
  }

  async function disconnect(opts) {
    var o = opts || {};
    clearTimeout(pushTimer);
    await stopAllListeners();

    sessionPassword = '';

    if (o.signOut === true && cbAuth && typeof cbAuth.signOut === 'function') {
      try { await cbAuth.signOut(); } catch (e) {}
    }

    isConnected = false;
    cbApp = null;
    cbAuth = null;
    cbRdb = null;
    cbDb = null;
    dbMode = 'none';
    currentUid = null;
    cachedRemoteDocs = {};
    inlineVoiceDataUrls = { kid: null, dad: null, mom: null };
    knownRemoteVersions = {};
    lastLocalWriteAt = {};
    lastSyncedHashes = {};

    if (o.clearConfig) {
      config = saveConfig(defaultConfig());
      safeStorageRemove(QUEUE_KEY);
      dirtyQueue = { dirtySlots: {}, updatedAt: 0 };
    } else {
      config.enabled = false;
      config = saveConfig(config);
    }

    emitStatus({
      phase: 'unconfigured',
      realtimeMode: 'none',
      label: '未开启云同步',
      detail: '已断开云同步（本机积分与录音完整保留）'
    });

    return { ok: true };
  }

  function notifyLocalChange(changeMeta) {
    if (applyingRemote) return;
    if (!config.enabled && !isConnected) return;

    var cm = changeMeta && typeof changeMeta === 'object' ? changeMeta : null;
    var explicitSlots = [];

    if (cm) {
      if (typeof cm.slot === 'string' && DOC_IDS[cm.slot]) explicitSlots.push(cm.slot);
      if (Array.isArray(cm.slots)) {
        for (var i = 0; i < cm.slots.length; i++) {
          if (DOC_IDS[cm.slots[i]]) explicitSlots.push(cm.slots[i]);
        }
      }
      if (typeof cm.role === 'string') {
        if (MEMBER_IDS.includes(cm.role)) explicitSlots.push('member_' + cm.role);
        else if (cm.role === 'family' || cm.role === 'meta') explicitSlots.push('meta');
      }
      if (Array.isArray(cm.roles)) {
        for (var j = 0; j < cm.roles.length; j++) {
          if (MEMBER_IDS.includes(cm.roles[j])) explicitSlots.push('member_' + cm.roles[j]);
        }
      }
      if (cm.meta || cm.family) explicitSlots.push('meta');
      if (cm.all) explicitSlots = explicitSlots.concat(ALL_DATA_SLOTS);
    }

    var localState = getLocalStateWithMeta();
    var detected = {};
    for (var e = 0; e < explicitSlots.length; e++) detected[explicitSlots[e]] = true;

    if (localState) {
      var metaH = payloadContentHash(buildMetaDocPayload(localState, 0));
      if (!lastSyncedHashes.meta || metaH !== lastSyncedHashes.meta) {
        detected.meta = true;
      }
      for (var r = 0; r < MEMBER_IDS.length; r++) {
        var role = MEMBER_IDS[r];
        var sKey = 'member_' + role;
        var mDoc = buildMemberDocPayload(localState, role, 0);
        if (mDoc) {
          var mH = payloadContentHash(mDoc);
          if (!lastSyncedHashes[sKey] || mH !== lastSyncedHashes[sKey]) {
            detected[sKey] = true;
          }
        }
      }
    } else if (!explicitSlots.length) {
      for (var a = 0; a < ALL_DATA_SLOTS.length; a++) detected[ALL_DATA_SLOTS[a]] = true;
    }

    var finalSlots = Object.keys(detected);
    for (var f = 0; f < finalSlots.length; f++) {
      markSlotDirty(finalSlots[f]);
    }

    if (finalSlots.length) {
      schedulePushFlush();
    }
  }

  async function forceSyncNow() {
    clearTimeout(pushTimer);
    if (!isConnected) {
      if (config.enabled && config.envId) {
        var connRes = await connect({ silent: !sessionPassword, password: sessionPassword || undefined });
        return { ok: connRes.ok, message: connRes.message };
      }
      return { ok: false, message: '尚未连接云同步' };
    }
    if (!isOnlineNow()) {
      emitStatus({ phase: 'offline', label: '离线暂存', detail: '当前无网络连接，联网后自动同步' });
      return { ok: false, message: '当前无网络连接' };
    }

    try {
      emitStatus({ phase: 'syncing', label: '同步中…', detail: '正在拉取最新云端记录并补传变更' });
      var remoteDocs = await pullAllRemoteDocs();
      if (remoteDocs.length) {
        await processIncomingDocs(remoteDocs, 'force_sync');
      }
      var localState = getLocalStateWithMeta();
      if (localState) {
        var rMap = indexRemoteDocs(remoteDocs);
        if (!rMap.meta || payloadContentHash(buildMetaDocPayload(localState, 0)) !== payloadContentHash(rMap.meta)) {
          markSlotDirty('meta');
        }
        for (var i = 0; i < MEMBER_IDS.length; i++) {
          var role = MEMBER_IDS[i];
          var mDoc = buildMemberDocPayload(localState, role, 0);
          if (mDoc && (!rMap[role] || payloadContentHash(mDoc) !== payloadContentHash(rMap[role]))) {
            markSlotDirty('member_' + role);
          }
        }
      }
      var res = await flushDirtyQueue();
      if (isConnected && status.realtimeMode === 'none') {
        startLiveListener();
      }
      return { ok: res.ok, message: res.message || '同步完成' };
    } catch (err) {
      var msg = err && err.message ? err.message : String(err);
      emitStatus({ phase: 'error', label: '同步异常', detail: '手动同步失败：' + msg });
      return { ok: false, message: msg };
    }
  }

  function bindLifecycleListeners() {
    if (lifecycleBound || !globalScope || typeof globalScope.addEventListener !== 'function') return;
    lifecycleBound = true;

    globalScope.addEventListener('online', function () {
      if (!config.enabled) return;
      emitStatus({ phase: 'syncing', label: '网络已恢复', detail: '正在恢复云同步并补传离线记录…' });
      if (isConnected) {
        if (smartPollActive && isPageVisibleNow() && !smartPollTimer) {
          smartPollTimer = setInterval(function () { runSmartPollTick(); }, SMART_POLL_INTERVAL_MS);
        }
        forceSyncNow().catch(function () {});
      } else if (config.envId) {
        connect({ silent: !sessionPassword, password: sessionPassword || undefined }).catch(function () {});
      }
    });

    globalScope.addEventListener('offline', function () {
      if (smartPollTimer) {
        clearInterval(smartPollTimer);
        smartPollTimer = null;
      }
      if (!config.enabled) return;
      emitStatus({
        phase: 'offline',
        label: '离线暂存',
        detail: '当前离线，打卡已安全保存在本机，联网后自动同步'
      });
    });

    if (globalScope.document && typeof globalScope.document.addEventListener === 'function') {
      globalScope.document.addEventListener('visibilitychange', function () {
        if (!config.enabled) return;
        if (!isPageVisibleNow()) {
          /* 切后台立即暂停智能轻轮询，省电省资源点 */
          if (smartPollTimer) {
            clearInterval(smartPollTimer);
            smartPollTimer = null;
          }
          return;
        }
        /* 切回前台立刻拉一次最新状态并恢复智能轮询 */
        if (!isOnlineNow()) return;
        if (isConnected) {
          if (smartPollActive && !smartPollTimer) {
            smartPollTimer = setInterval(function () { runSmartPollTick(); }, SMART_POLL_INTERVAL_MS);
          }
          if (dbMode === 'rdb' && status.realtimeMode === 'poll') {
            runSmartPollTick();
            if (Object.keys(dirtyQueue.dirtySlots || {}).length > 0) {
              flushDirtyQueue().catch(function () {});
            }
          } else {
            forceSyncNow().catch(function () {});
          }
        } else if (config.envId) {
          connect({ silent: !sessionPassword, password: sessionPassword || undefined }).catch(function () {});
        }
      });
    }
  }

  function init(nextHooks) {
    hooks = nextHooks && typeof nextHooks === 'object' ? nextHooks : {};
    config = loadConfig();
    persistedMeta = loadPersistedMeta();
    dirtyQueue = loadDirtyQueue();
    bindLifecycleListeners();

    var preferredRole = null;
    if (globalScope && globalScope.location && globalScope.location.search) {
      preferredRole = parsePreferredRoleFromSearch(globalScope.location.search);
    }

    var boundFromHash = false;
    var bindingPayload = null;
    if (globalScope && globalScope.location && globalScope.location.hash) {
      bindingPayload = parseBindingHash(globalScope.location.hash);
      if (bindingPayload) {
        boundFromHash = true;
        try {
          if (globalScope.history && typeof globalScope.history.replaceState === 'function') {
            globalScope.history.replaceState(
              null,
              '',
              (globalScope.location.pathname || '/') + (globalScope.location.search || '')
            );
          }
        } catch (e) {}

        var importedEnvId = bindingPayload.envId || DEFAULT_CONFIG.envId;
        var importedAccessKey = (typeof bindingPayload.accessKey === 'string' && bindingPayload.accessKey)
          ? bindingPayload.accessKey
          : (importedEnvId === DEFAULT_CONFIG.envId ? DEFAULT_CONFIG.accessKey : '');

        config = saveConfig({
          envId: importedEnvId,
          region: bindingPayload.region || DEFAULT_CONFIG.region,
          accessKey: importedAccessKey,
          collection: bindingPayload.collection || DEFAULT_CONFIG.collection,
          username: bindingPayload.username || DEFAULT_CONFIG.username,
          voiceSync: bindingPayload.voiceSync !== false,
          deviceId: config.deviceId,
          deviceLabel: bindingPayload.deviceLabel || config.deviceLabel || '家庭手机',
          enabled: true
        });

        if (typeof hooks.onBindingImported === 'function') {
          try {
            hooks.onBindingImported({
              envId: config.envId,
              username: config.username,
              deviceLabel: config.deviceLabel,
              preferredRole: preferredRole,
              hasPassword: Boolean(bindingPayload.password)
            });
          } catch (e) {}
        }

        if (bindingPayload.password) {
          connect({
            envId: config.envId,
            region: config.region,
            accessKey: config.accessKey,
            collection: config.collection,
            username: config.username,
            voiceSync: config.voiceSync,
            deviceLabel: config.deviceLabel,
            password: bindingPayload.password
          }).catch(function () {});
        } else {
          connect({ silent: true }).catch(function () {});
        }

        return {
          boundFromHash: true,
          preferredRole: preferredRole,
          status: buildPublicStatus()
        };
      }
    }

    if (config.enabled && config.envId) {
      connect({ silent: true }).catch(function () {});
    } else {
      emitStatus({
        phase: 'unconfigured',
        realtimeMode: 'none',
        label: '未开启云同步',
        detail: '开启后可与家人手机实时同步积分与语音'
      });
    }

    return {
      boundFromHash: boundFromHash,
      preferredRole: preferredRole,
      status: buildPublicStatus()
    };
  }

  function getConfig() {
    return deepClone(config);
  }

  function getStatus() {
    return buildPublicStatus();
  }

  function hasSessionPassword() {
    return Boolean(sessionPassword && sessionPassword.length > 0);
  }

  return {
    init: init,
    getConfig: getConfig,
    getStatus: getStatus,
    connect: connect,
    disconnect: disconnect,
    notifyLocalChange: notifyLocalChange,
    forceSyncNow: forceSyncNow,
    syncNow: forceSyncNow,
    syncVoiceUpload: syncVoiceUpload,
    syncVoiceDelete: syncVoiceDelete,
    buildShareBindingUrl: buildShareBindingUrl,
    renderQrSvg: renderQrSvg,
    getSetupSql: getSetupSql,
    mergeStates: mergeStates,
    stampTaskToggle: stampTaskToggle,
    stampEntityMutation: stampEntityMutation,
    hasSessionPassword: hasSessionPassword,
    _internal: {
      DEFAULT_CONFIG: deepClone(DEFAULT_CONFIG),
      CONFIG_KEY: CONFIG_KEY,
      QUEUE_KEY: QUEUE_KEY,
      DOC_IDS: DOC_IDS,
      SMART_POLL_INTERVAL_MS: SMART_POLL_INTERVAL_MS,
      parseBindingHash: parseBindingHash,
      generateQrMatrix: generateQrMatrix,
      calcHistoryTotals: calcHistoryTotals,
      calibrateTotalEarned: calibrateTotalEarned,
      runSmartPollTick: runSmartPollTick
    }
  };
});
