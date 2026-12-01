// Lua scripts run inside Redis so large job fields are measured or truncated there and never
// reach this process in full. Each returns flat arrays to keep decoding allocation-free.

/**
 * Summaries for a list of job ids.
 * KEYS[1] queue key prefix ("bull:<queue>:"), ARGV[1] max failedReason chars, ARGV[2] max name
 * chars, ARGV[3..] ids.
 * Per job: id, name (truncated, with "…"), timestamp, processedOn, finishedOn, attempts made,
 *          delay, priority, progress, failedReason (truncated), strlen(data), attempts, then
 *          whether the job's lock exists ('1' or '0'; '' unless it started and has not finished)
 *          — or just the id when the job hash is missing.
 * Attempts made is BullMQ 5's atm, or attemptsMade, which BullMQ before 5 wrote.
 */
export const JOB_SUMMARIES = `
local prefix = KEYS[1]
local maxReason, maxName = tonumber(ARGV[1]), tonumber(ARGV[2])
local out = {}
for i = 3, #ARGV do
  local id = ARGV[i]
  local key = prefix .. id
  local f = redis.call('HMGET', key, 'name', 'timestamp', 'processedOn', 'finishedOn', 'atm', 'delay', 'priority', 'progress', 'failedReason', 'opts', 'attemptsMade')
  local found = false
  for j = 1, 11 do if f[j] then found = true break end end
  if not found then found = redis.call('EXISTS', key) == 1 end
  if not found then
    out[#out + 1] = {id}
  else
    local name = f[1]
    if name and #name > maxName then name = string.sub(name, 1, maxName) .. '…' end
    local reason = f[9]
    if reason and #reason > maxReason then reason = string.sub(reason, 1, maxReason) end
    local progress = f[8]
    if progress and #progress > 200 then progress = string.sub(progress, 1, 200) end
    local attempts = ''
    if f[10] and #f[10] < 65536 then
      local ok, opts = pcall(cjson.decode, f[10])
      if ok and type(opts) == 'table' and opts['attempts'] then attempts = tostring(opts['attempts']) end
    end
    -- A worker that dies leaves its job active; the lock it renewed expires (see JOB_DETAIL).
    local locked = ''
    if f[3] and not f[4] then locked = tostring(redis.call('EXISTS', key .. ':lock')) end
    out[#out + 1] = {id, name or '', f[2] or '0', f[3] or '', f[4] or '', f[5] or f[11] or '0', f[6] or '0', f[7] or '0', progress or '', reason or '', redis.call('HSTRLEN', key, 'data'), attempts, locked}
  end
end
return out
`

/**
 * Where each job is now: its state, "unknown" when its hash is in no state's list or set, or ""
 * when the hash is gone. KEYS[1] queue key prefix, ARGV ids. Sorted sets are checked first
 * (O(log n)); lists only when the job is in none of them, active (short) before wait.
 */
export const JOBS_NOW = `
local prefix = KEYS[1]
local sets = {'delayed', 'prioritized', 'waiting-children', 'completed', 'failed'}
local lists = {{'active', 'active'}, {'wait', 'waiting'}, {'paused', 'paused'}}
local out = {}
for i = 1, #ARGV do
  local id = ARGV[i]
  local state = ''
  if redis.call('EXISTS', prefix .. id) == 1 then
    state = 'unknown'
    for _, s in ipairs(sets) do
      if redis.call('ZSCORE', prefix .. s, id) then state = s break end
    end
    if state == 'unknown' then
      for _, l in ipairs(lists) do
        if redis.call('LPOS', prefix .. l[1], id) then state = l[2] break end
      end
    end
  end
  out[i] = state
end
return out
`

/**
 * One job with every large field truncated to ARGV[1] bytes, and its name to ARGV[2] (with "…").
 * KEYS[1] job key, KEYS[2] logs key.
 * Returns: found(0/1), then [value, fullLength] pairs for data, opts, returnvalue, failedReason,
 * progress, then name, timestamp, processedOn, finishedOn, attempts made (atm, or attemptsMade
 * from BullMQ before 5), ats, delay, priority, parentKey, pb, whether the job's lock exists
 * ('1' or '0'; '' unless the job started and has not finished), defa (a deferred failure, cut to
 * 300 bytes), logCount, the number of stored
 * stack traces (-1 when unparsable), and [trace, fullLength] pairs for the newest 10 traces
 * (BullMQ stores one per failed attempt), each cut to 16 KB.
 * A worker holds "<job>:lock" while it runs the job and renews it (lockDuration, 30 s by
 * default); when the worker dies the lock expires but the job stays active until a live worker
 * of the queue runs its stalled-jobs check.
 */
export const JOB_DETAIL = `
local key = KEYS[1]
local max = tonumber(ARGV[1])
if redis.call('EXISTS', key) == 0 then return {0} end
local out = {1}
for _, field in ipairs({'data', 'opts', 'returnvalue', 'failedReason', 'progress'}) do
  local len = redis.call('HSTRLEN', key, field)
  local value = ''
  if len > 0 then
    value = redis.call('HGET', key, field)
    -- HGET still copies the field inside Redis, but only the truncated slice is sent.
    if len > max then value = string.sub(value, 1, max) end
  end
  out[#out + 1] = value
  out[#out + 1] = len
end
local f = redis.call('HMGET', key, 'name', 'timestamp', 'processedOn', 'finishedOn', 'atm', 'ats', 'delay', 'priority', 'parentKey', 'pb', 'attemptsMade', 'defa')
local maxName = tonumber(ARGV[2])
if f[1] and #f[1] > maxName then f[1] = string.sub(f[1], 1, maxName) .. '…' end
f[5] = f[5] or f[11]
f[11] = ''
if f[3] and not f[4] then f[11] = tostring(redis.call('EXISTS', key .. ':lock')) end
f[12] = string.sub(f[12] or '', 1, 300)
for i = 1, 12 do out[#out + 1] = f[i] or '' end
out[#out + 1] = redis.call('LLEN', KEYS[2])
local tlen = redis.call('HSTRLEN', key, 'stacktrace')
local traces = {}
local total = 0
if tlen > 0 then
  local raw = redis.call('HGET', key, 'stacktrace')
  local ok, arr = false, nil
  if tlen <= 1048576 then ok, arr = pcall(cjson.decode, raw) end
  if ok and type(arr) == 'table' then
    total = #arr
    for i = math.max(1, #arr - 9), #arr do
      local t = arr[i]
      if type(t) ~= 'string' then t = '' end
      traces[#traces + 1] = string.sub(t, 1, 16384)
      traces[#traces + 1] = #t
    end
  else
    total = -1
    traces = {string.sub(raw, 1, 16384), tlen}
  end
end
out[#out + 1] = total
for _, v in ipairs(traces) do out[#out + 1] = v end
return out
`

/**
 * A job's log lines from ARGV[1], each cut to ARGV[3] bytes inside Redis: workers can log lines of
 * any size. Copying a line into Lua costs about 2 ms per MB, so the script stops once the lines it
 * read add up to ARGV[4] bytes (always reading one) and the caller runs it again from there.
 * KEYS[1] logs key, ARGV[2] most lines. Returns {total, line, fullLength, ...}.
 */
export const JOB_LOGS = `
local from, count, max, budget = tonumber(ARGV[1]), tonumber(ARGV[2]), tonumber(ARGV[3]), tonumber(ARGV[4])
local total = redis.call('LLEN', KEYS[1])
local out = {total}
local read = 0
for i = from, math.min(total, from + count) - 1 do
  if read >= budget then break end
  local line = redis.call('LINDEX', KEYS[1], i) or ''
  read = read + #line
  out[#out + 1] = string.sub(line, 1, max)
  out[#out + 1] = #line
end
return out
`

/**
 * Finds one job's newest runs in the queue's event stream, so earlier attempts get times too
 * (the job hash only keeps the latest attempt's processedOn/finishedOn). Reads newest first,
 * from the end id back to the start id, and stops once it has the runs asked for, so a long
 * stream costs no more than the attempts need. KEYS[1] events stream, KEYS[2] queue meta,
 * ARGV[1] job id, ARGV[2] start id, ARGV[3] end id, ARGV[4] max entries to read, ARGV[5] runs
 * wanted. Returns [streamFirstMs, maxLenEvents, cutShort, runStart, runEnd, ...] in time order;
 * only this job's entries leave Redis. A run ends on completed, failed, delayed (a retry with
 * backoff) or waiting from active (a retry without backoff). A run that stalled (waiting, then
 * stalled) or ended any other way does not count as an attempt. runEnd is 0 for a run still
 * going. streamFirstMs is 0 for an empty stream; cutShort is 1 when the read budget ran out.
 */
export const JOB_RUNS = `
local job, cursor, stop, budget, want = ARGV[1], ARGV[3], ARGV[2], tonumber(ARGV[4]), tonumber(ARGV[5])
local first = redis.call('XRANGE', KEYS[1], '-', '+', 'COUNT', 1)
local out = {0, tonumber(redis.call('HGET', KEYS[2], 'opts.maxLenEvents')) or 0, 0}
if #first > 0 then out[1] = tonumber(string.match(first[1][1], '^(%d+)')) end
local runs, finish, seen, stalled = {}, nil, false, false
while budget > 0 and #runs < want do
  local entries = redis.call('XREVRANGE', KEYS[1], cursor, stop, 'COUNT', math.min(500, budget))
  if #entries == 0 then break end
  budget = budget - #entries
  for _, e in ipairs(entries) do
    local f = e[2]
    local event, id, prev = nil, nil, nil
    for i = 1, #f, 2 do
      if f[i] == 'event' then event = f[i + 1] elseif f[i] == 'jobId' then id = f[i + 1] elseif f[i] == 'prev' then prev = f[i + 1] end
    end
    if id == job and event ~= 'progress' then
      local at = tonumber(string.match(e[1], '^(%d+)'))
      if event == 'active' then
        if finish then
          runs[#runs + 1] = {at, finish}
        elseif not seen then
          runs[#runs + 1] = {at, 0}
        end
        finish, stalled = nil, false
      elseif event == 'completed' or event == 'failed' or event == 'delayed' then
        finish, stalled = at, false
      elseif event == 'waiting' and prev == 'active' and not stalled then
        finish = at
      elseif event == 'stalled' then
        finish, stalled = nil, true
      elseif event ~= 'retries-exhausted' then
        finish, stalled = nil, false
      end
      seen = true
      if #runs >= want then break end
    end
  end
  cursor = '(' .. entries[#entries][1]
end
if budget <= 0 and #runs < want then out[3] = 1 end
for i = #runs, 1, -1 do
  out[#out + 1] = runs[i][1]
  out[#out + 1] = runs[i][2]
end
return out
`

/**
 * Lua helpers for when waiting jobs became ready to run. readyAt(base, id) returns that time (ms,
 * 0 when the job is gone) and whether the job was added with lifo. A job is ready when it was
 * added plus its delay; BullMQ sets the hash's delay to 0 when it promotes a delayed job, so the
 * delay asked for is read from opts. A job that ran before (a retry, or one moved back after it
 * stalled) is ready no earlier than its last start.
 *
 * oldestReady(base) returns the earliest ready time of a job in wait, paused or prioritized, 0 when
 * none. Bounded: in a list, plain jobs go in on the left and lifo jobs on the right, so the oldest
 * of each sits where the two meet: at the right end unless the tail is lifo, and then found by
 * bisection (about 20 reads at a million jobs). In prioritized, score is priority * 2^32 + an
 * insertion counter, so the first job of each priority is that priority's oldest; it reads the
 * first job of up to 32 priorities.
 */
const OLDEST_LUA = `
local function readyAt(base, id)
  if not id or string.sub(id, 1, 2) == '0:' then return 0, false end
  local f = redis.call('HMGET', base .. id, 'timestamp', 'delay', 'opts', 'processedOn')
  local added = tonumber(f[1]) or 0
  if added == 0 then return 0, false end
  local delay, lifo = tonumber(f[2]) or 0, false
  if f[3] and #f[3] < 65536 then
    local ok, o = pcall(cjson.decode, f[3])
    if ok and type(o) == 'table' then
      if type(o.delay) == 'number' then delay = math.max(delay, o.delay) end
      lifo = o.lifo == true
    end
  end
  return math.max(added + delay, tonumber(f[4]) or 0), lifo
end
local function oldestReady(base)
  local best = 0
  local function take(r)
    if r > 0 and (best == 0 or r < best) then best = r end
  end
  for _, list in ipairs({'wait', 'paused'}) do
    local key = base .. list
    local n = redis.call('LLEN', key)
    local tail = n > 0 and redis.call('LRANGE', key, -10, -1) or {}
    local edgeLifo = false
    for i, id in ipairs(tail) do
      local r, lifo = readyAt(base, id)
      take(r)
      if i == 1 then edgeLifo = lifo end
    end
    if edgeLifo and n > #tail then
      -- The first lifo job is in [0, n - #tail], whose last index is lifo.
      local lo, hi = 0, n - #tail
      while lo < hi do
        local mid = math.floor((lo + hi) / 2)
        local _, lifo = readyAt(base, redis.call('LINDEX', key, mid))
        if lifo then hi = mid else lo = mid + 1 end
      end
      take((readyAt(base, redis.call('LINDEX', key, lo))))
      if lo > 0 then take((readyAt(base, redis.call('LINDEX', key, lo - 1)))) end
    end
  end
  local pkey = base .. 'prioritized'
  local first = redis.call('ZRANGE', pkey, 0, 0, 'WITHSCORES')
  local levels = 0
  while first[1] and levels < 32 do
    take((readyAt(base, first[1])))
    levels = levels + 1
    local nextLevel = (math.floor(tonumber(first[2]) / 4294967296) + 1) * 4294967296
    first = redis.call('ZRANGEBYSCORE', pkey, string.format('%.0f', nextLevel), '+inf', 'WITHSCORES', 'LIMIT', 0, 1)
  end
  return best
end
`

/**
 * Backlog facts for one queue's health overview. KEYS[1] queue key prefix, ARGV[1] newest
 * waiting jobs to sample, ARGV[2] start of the window new arrivals are counted in (ms). Returns
 * [oldestReadyMs, sampled, sampledInWindow, earliestInWindowMs, newestMs, lastFinishedMs,
 * nextSchedulerMs]; 0 means unknown. Reads a handful of keys, never whole lists.
 */
export const QUEUE_BACKLOG = `
local base = KEYS[1]
${OLDEST_LUA}
local oldest = oldestReady(base)
-- New jobs go in on the left, so the left end holds the newest.
local since = tonumber(ARGV[2])
local sampled, recent, first, latest = 0, 0, 0, 0
for _, id in ipairs(redis.call('LRANGE', base .. 'wait', 0, tonumber(ARGV[1]) - 1)) do
  local r = readyAt(base, id)
  if r > 0 then
    sampled = sampled + 1
    if r > latest then latest = r end
    if r >= since then
      recent = recent + 1
      if first == 0 or r < first then first = r end
    end
  end
end
local last = 0
for _, set in ipairs({'completed', 'failed'}) do
  local top = redis.call('ZREVRANGE', base .. set, 0, 0, 'WITHSCORES')
  if top[2] then last = math.max(last, tonumber(top[2])) end
end
local nextRun = redis.call('ZRANGE', base .. 'repeat', 0, 0, 'WITHSCORES')
return {oldest, sampled, recent, first, latest, last, tonumber(nextRun[2] or 0)}
`

/** Lua: oldestReady (see OLDEST_LUA) of one queue, for the alert metric and the Prometheus scrape. */
export const OLDEST_WAITING = `
${OLDEST_LUA}
return oldestReady(KEYS[1])
`

/**
 * Lua: what a payload search may look at. With redaction rules ({ k = {name = 1}, p = {{seg, ...}} },
 * see luaRules in redaction.ts) the payload is decoded and every hidden value emptied before the
 * search, so nobody can find a secret by guessing it. A payload with nothing hidden is searched
 * as stored; one that is not JSON too, since BullMQ always stores JSON.
 */
const HIDE_LUA = `
local function hnorm(s) return (string.gsub(string.lower(s), '[^a-z0-9]', '')) end
local function hideWalk(t, path, hide)
  local hid = false
  for k, v in pairs(t) do
    local seg = type(k) == 'number' and tostring(k - 1) or hnorm(tostring(k))
    path[#path + 1] = seg
    local hit = hide.k[seg] ~= nil
    if not hit then
      for _, r in ipairs(hide.p) do
        if #r == #path then
          local same = true
          for i = 1, #r do
            if r[i] ~= '*' and r[i] ~= path[i] then same = false break end
          end
          if same then hit = true break end
        end
      end
    end
    -- Deeper than 64 levels nothing is checked, so it is emptied too, as redactValue hides it.
    if hit or (type(v) == 'table' and #path >= 64) then
      t[k] = ''
      hid = true
    elseif type(v) == 'table' and hideWalk(v, path, hide) then
      hid = true
    end
    path[#path] = nil
  end
  return hid
end
local function searchable(data, hide)
  if not hide or not data or data == '' then return data end
  local ok, t = pcall(cjson.decode, data)
  if not ok or type(t) ~= 'table' then return data end
  if not hideWalk(t, {}, hide) then return data end
  local encoded, s = pcall(cjson.encode, t)
  if not encoded then return '' end
  return (string.gsub(s, '\\\\/', '/'))
end
-- Only a payload that has the text as stored is decoded, so a search costs what it did before
-- unless the payload might match.
local function payloadHas(data, needle, hide)
  if not data or not string.find(data, needle, 1, true) then return false end
  return hide == nil or string.find(searchable(data, hide), needle, 1, true) ~= nil
end
`

/**
 * Lua: whether BullMQ's metrics were left behind by workers that no longer record them. A worker
 * with metrics moves prevTS (lastTS, the newer of completed's and failed's) whenever a job finishes in
 * a new minute, so a job in the completed or failed set that finished more than two minutes after it
 * was finished by a worker without them, and the counters stopped.
 */
const METRICS_STALE = `
local function stale(lastTS, completedKey, failedKey)
  local newest = 0
  for _, key in ipairs({completedKey, failedKey}) do
    newest = math.max(newest, tonumber(redis.call('ZRANGE', key, -1, -1, 'WITHSCORES')[2]) or 0)
  end
  return newest > lastTS + 120000
end
`

/**
 * Completed and failed counts from BullMQ's per-minute metrics, ending at ARGV[1] (ms).
 * KEYS: metrics:completed, metrics:completed:data, metrics:failed, metrics:failed:data, completed, failed.
 * ARGV[2] '1' also returns 30 per-minute values, oldest first, ending at the last full minute
 * (the current one has only begun, so drawing it would read as a drop); ARGV[3] '1' also
 * returns 24-hour totals.
 *
 * BullMQ only appends to the data list when a job finishes, so the head of the list is the
 * minute before prevTS, not the current minute; the current minute is count - prevCount.
 * Metrics left behind by workers that no longer record them read as off (see METRICS_STALE).
 * Returns {enabled, completed30, failed30, completedSeries, failedSeries, completed24h, failed24h}.
 */
export const QUEUE_METRICS = `
${METRICS_STALE}
local nowMin = math.floor(tonumber(ARGV[1]) / 60000)
local withSeries = ARGV[2] == '1'
local withDay = ARGV[3] == '1'
local enabled = 0

local function window(meta, dataKey, minutes, series)
  local sum = 0
  local oldest = nowMin - minutes + 1
  if not meta[2] then
    if series then for i = 1, minutes do series[i] = 0 end end
    return sum
  end
  local prevMin = math.floor(tonumber(meta[2]) / 60000)
  local first = series and oldest - 1 or oldest
  local need = math.min(prevMin - 1 - first, minutes + 1)
  local data = {}
  if need >= 0 then data = redis.call('LRANGE', dataKey, 0, need) end
  for m = first, nowMin do
    local v = 0
    if m == prevMin then
      v = tonumber(meta[1] or 0) - tonumber(meta[3] or 0)
    elseif m < prevMin then
      v = tonumber(data[prevMin - m] or 0)
    end
    if m >= oldest then sum = sum + v end
    if series and m < nowMin then series[#series + 1] = v end
  end
  return sum
end

local out = {}
local lastTS = 0
for k = 1, 3, 2 do
  local meta = redis.call('HMGET', KEYS[k], 'count', 'prevTS', 'prevCount')
  if meta[2] then enabled = 1; lastTS = math.max(lastTS, tonumber(meta[2]) or 0) end
  local series = {}
  local sum = window(meta, KEYS[k + 1], 30, withSeries and series or nil)
  local day, hourAgo = 0, 0
  if withDay then
    day = window(meta, KEYS[k + 1], 1440, nil)
    -- The last 5 full minutes, an hour earlier (minutes 61 to 65 ago).
    local long = {}
    window(meta, KEYS[k + 1], 66, long)
    for i = 1, 5 do hourAgo = hourAgo + long[i] end
  end
  out[#out + 1] = {sum, series, day, hourAgo}
end
if enabled == 1 and stale(lastTS, KEYS[5], KEYS[6]) then enabled = 0 end
return {enabled, out[1][1], out[2][1], out[1][2], out[2][2], out[1][3], out[2][3], out[1][4], out[2][4]}
`

/**
 * The queue list's reads for a batch of queues in one call: each state's LLEN or ZCARD, whether
 * the queue is paused, and the per-minute values QUEUE_METRICS sums for its 30-minute window. One
 * reply per batch instead of one per command keeps a long list cheap to decode.
 * KEYS[1] the connection's prefix ("bull"). ARGV[1] now (ms), ARGV[2] the number of states n,
 * then n pairs of state key ("wait") and 'l' (a list) or 'z' (a sorted set), then queue names.
 * Returns one string, a line per queue: "<n counts>,<paused 0/1>;<completed>;<failed>", where
 * completed and failed are BullMQ's metrics as stored: "count,prevTS,prevCount" and then the
 * newest per-minute values the 31 minutes from now-30 to now need, or empty where BullMQ has no
 * metrics for them. Node lines the values up by minute (see minutes() in queues.ts): doing that
 * here, value by value, took most of the script's time.
 * A key of the wrong type counts 0, as a failed command did in the pipeline this replaces.
 */
export const QUEUE_LIST = `
${METRICS_STALE}
local nowMin = math.floor(tonumber(ARGV[1]) / 60000)
local n = tonumber(ARGV[2])
local function count(command, key)
  local v = redis.pcall(command, key)
  if type(v) == 'number' then return v end
  return 0
end
local lastTS = 0
local function minutes(key)
  local meta = redis.call('HMGET', key, 'count', 'prevTS', 'prevCount')
  if not meta[2] then return '' end
  lastTS = math.max(lastTS, tonumber(meta[2]) or 0)
  local need = math.min(math.floor(tonumber(meta[2]) / 60000) - 1 - (nowMin - 30), 31)
  local head = (meta[1] or '0') .. ',' .. meta[2] .. ',' .. (meta[3] or '0')
  if need < 0 then return head end
  return head .. ',' .. table.concat(redis.call('LRANGE', key .. ':data', 0, need), ',')
end
local lines = {}
for i = 3 + 2 * n, #ARGV do
  local base = KEYS[1] .. ':' .. ARGV[i] .. ':'
  local row = {}
  for s = 1, n do row[s] = count(ARGV[2 + 2 * s] == 'l' and 'LLEN' or 'ZCARD', base .. ARGV[1 + 2 * s]) end
  row[n + 1] = redis.pcall('HEXISTS', base .. 'meta', 'paused') == 1 and 1 or 0
  lastTS = 0
  local ok, completed = pcall(minutes, base .. 'metrics:completed')
  local ok2, failed = pcall(minutes, base .. 'metrics:failed')
  -- A key of the wrong type reads as metrics off, as QUEUE_METRICS failing did.
  if not (ok and ok2) then completed, failed = '', '' end
  if lastTS > 0 then
    local ok3, old = pcall(stale, lastTS, base .. 'completed', base .. 'failed')
    if ok3 and old then completed, failed = '', '' end
  end
  lines[#lines + 1] = table.concat(row, ',') .. ';' .. completed .. ';' .. failed
end
return table.concat(lines, '\\n')
`

/**
 * Lua: an error's fingerprint, its first line that isn't blank with the parts that vary swapped
 * out, so one problem is one group: emails become <email>, UUIDs and hex ids <id>, the property in
 * "reading 'x'" <key>, and numbers of 4+ digits <n>. Short numbers stay, so SMTP 421 and 550
 * (or HTTP 502 and 504) remain different errors. fingerprint.ts does the same outside Redis, byte
 * for byte; change both together.
 */
const SIGNATURE_LUA = `
-- Settings › Redaction's key names ({ name = 1 }, normalized), or nil: their values, and passwords
-- in URLs, never reach a fingerprint. Each script sets it from its arguments before grouping.
local SIG_KEYS = nil
local function sigNorm(s) return (string.gsub(string.lower(s), '[^a-z0-9]', '')) end
local function sigPair(key, sep, value)
  if SIG_KEYS[sigNorm(key)] then return key .. sep .. '<hidden>' end
end
local function sigScheme(key, sep, scheme, value)
  local word = string.lower(scheme)
  if SIG_KEYS[sigNorm(key)] and (string.find(word, '^bearer%s') or string.find(word, '^basic%s') or string.find(word, '^token%s')) then
    return key .. sep .. '<hidden>'
  end
end
local function sigHide(line)
  if not SIG_KEYS then return line end
  line = string.gsub(line, '(%a[%w+.-]*://)([^/%s:@]*):([^@/%s]+)@', '%1%2:<hidden>@')
  line = string.gsub(line, [=[([%w_%$%-]+)(["']?%s*[:=]%s*)("[^"]*"?)]=], sigPair)
  line = string.gsub(line, [=[([%w_%$%-]+)(["']?%s*[:=]%s*)('[^']*'?)]=], sigPair)
  -- An unquoted value stops at ?, so a token in a URL's query is looked at on its own (see PAIR in redaction.ts).
  line = string.gsub(line, [=[([%w_%$%-]+)(["']?%s*[:=]%s*)(%a+%s+)([^%s,;&}%]%)"'?]+)]=], sigScheme)
  line = string.gsub(line, [=[([%w_%$%-]+)(["']?%s*[:=]%s*)([^%s,;&}%]%)"'?]+)]=], sigPair)
  return line
end
local function hexid(token)
  if string.find(token, '%d') and string.find(token, '%a') then return '<id>' end
  return token
end
local function signature(reason)
  -- Its first line that isn't blank: Prisma's messages, for one, start with a line break.
  local line = string.match(reason or '', '^%s*([^\\n]*)') or ''
  line = sigHide(string.sub(line, 1, 300))
  line = string.gsub(line, '[%w%._%%+%-]+@[%w%.%-]+%.%a+', '<email>')
  line = string.gsub(line, '%x%x%x%x%x%x%x%x%-%x%x%x%x%-%x%x%x%x%-%x%x%x%x%-%x%x%x%x%x%x%x%x%x%x%x%x', '<id>')
  line = string.gsub(line, '%f[%w]%x%x%x%x%x%x%x%x+%f[%W]', hexid)
  line = string.gsub(line, "reading '[^']*'", "reading '<key>'")
  line = string.gsub(line, '%d%d%d%d+', '<n>')
  line = string.sub(line, 1, 160)
  if line == '' then line = '(no reason)' end
  return line
end
`

/**
 * Lua: the job filter. spec is decoded JSON (see JobFilter in queues.ts): q (lowercase, id or
 * name), names (exact), tf/from/to (a time field between two ms values), pmin/pmax, att
 * ('retried' or 'exhausted'), dmin (ms), err (error signature), data (text in the payload, with
 * hide: the redaction rules it skips).
 * Reads the job hash once with HMGET, and the payload only when asked to search it.
 */
const MATCH_LUA = `${SIGNATURE_LUA}${HIDE_LUA}
local function prepare(spec)
  spec.left = spec.maxBytes
  spec.maxBytes = nil
  if spec.sk then SIG_KEYS = spec.sk end
  if spec.names then
    local set = {}
    for _, n in ipairs(spec.names) do set[n] = true end
    spec.nameSet = set
  end
  return spec
end
local function matches(jk, id, spec)
  local f = redis.call('HMGET', jk, 'name', 'timestamp', 'processedOn', 'finishedOn', 'priority', 'atm', 'failedReason', 'opts', 'attemptsMade')
  local name = f[1] or ''
  f[6] = f[6] or f[9]
  if spec.q and not string.find(string.lower(name), spec.q, 1, true) and not string.find(string.lower(id), spec.q, 1, true) then return false end
  if spec.nameSet and not spec.nameSet[name] then return false end
  if spec.tf then
    local v = tonumber(f[spec.tf == 'processedOn' and 3 or spec.tf == 'finishedOn' and 4 or 2] or '')
    if not v or (spec.from and v < spec.from) or (spec.to and v > spec.to) then return false end
  end
  if spec.pmin or spec.pmax then
    local p = tonumber(f[5] or '') or 0
    if (spec.pmin and p < spec.pmin) or (spec.pmax and p > spec.pmax) then return false end
  end
  if spec.att then
    local atm = tonumber(f[6] or '') or 0
    if spec.att == 'retried' and atm < 2 then return false end
    if spec.att == 'exhausted' then
      local max = tonumber(string.match(f[8] or '', '"attempts"%s*:%s*(%d+)') or '') or 1
      if atm < max then return false end
    end
  end
  if spec.dmin then
    local p, e = tonumber(f[3] or ''), tonumber(f[4] or '')
    if not p or not e or e - p < spec.dmin then return false end
  end
  if spec.err then
    if not f[7] then return false end
    -- Bullship works out the fingerprints of the jobs a batch reads (spec.eh, id → match) first;
    -- only a job it didn't read, such as one that arrived since, is fingerprinted here.
    local hit = spec.eh and spec.eh[id]
    if hit == nil then hit = signature(f[7]) == spec.err end
    if not hit then return false end
  end
  if spec.data then
    -- Payloads are the big reads: stop (spec.out) once spec.left bytes are used up.
    if spec.left then
      local n = redis.call('HSTRLEN', jk, 'data')
      if n > spec.left then
        spec.out = true
        return false
      end
      spec.left = spec.left - n
    end
    if not payloadHas(redis.call('HGET', jk, 'data'), spec.data, spec.hide) then return false end
  end
  return true
end
`

/**
 * Lua: job sorting, shared by SORT_JOBS and FILTER_JOBS. Rows are {value, id, state, added}; set
 * `desc` before sorting. Jobs without a value sort last in both directions, newest added first.
 */
const SORT_LUA = `
local desc = false
local function before(a, b)
  local x, y = a[1], b[1]
  if x == nil or y == nil then
    if x == nil and y == nil then
      if a[4] ~= b[4] then return a[4] > b[4] end
      return a[2] < b[2]
    end
    return y == nil
  end
  if x ~= y then
    local tx, ty = type(x), type(y)
    if tx ~= ty then return tx == 'number' end
    if desc then return x > y end
    return x < y
  end
  return a[2] < b[2]
end
-- The value a job sorts by (nil when it has none), and its add time when it has none (else 0).
-- score: its finish time, when the caller has it from the completed or failed set.
local function sortValue(field, jk, id, state, score)
  local v, added
  if field == 'id' then v = tonumber(id) or id
  elseif field == 'state' then v = state
  elseif field == 'name' then v = string.lower(redis.call('HGET', jk, 'name') or '')
  elseif field == 'failedReason' then
    if state == 'failed' then v = redis.call('HGET', jk, 'failedReason') or nil end
  elseif field == 'duration' then
    local f = redis.call('HMGET', jk, 'processedOn', 'finishedOn')
    if f[1] and f[2] then v = tonumber(f[2]) - tonumber(f[1]) end
  elseif score then v = score
  elseif field == 'finishedOn' then
    local f = redis.call('HMGET', jk, 'finishedOn', 'timestamp')
    v = tonumber(f[1] or '')
    added = tonumber(f[2] or '') or 0
  elseif field == 'atm' then
    local f = redis.call('HMGET', jk, 'atm', 'attemptsMade')
    v = tonumber(f[1] or f[2] or '') or 0
  else
    v = tonumber(redis.call('HGET', jk, field) or '')
    if v == nil and field == 'priority' then v = 0 end
  end
  if v ~= nil then added = 0
  elseif added == nil then added = tonumber(redis.call('HGET', jk, 'timestamp') or '') or 0 end
  return v, added
end
`

/**
 * Sorts the jobs of one or more states inside Redis and returns one page (filters run in
 * FILTER_JOBS instead).
 * KEYS[1] queue key prefix. ARGV: field, dir, start, count, cap, then (state, key suffix, 'l' for
 * list or 'z' for sorted set) triples.
 * Fields: id, name, state, timestamp, processedOn, finishedOn, duration, atm, priority,
 * failedReason. Jobs without a value sort last in both directions.
 * Returns {-1, total} when the states hold more than cap jobs, else {total, total, id, state, ...}.
 */
export const SORT_JOBS = `${SORT_LUA}
local base = KEYS[1]
local field = ARGV[1]
desc = ARGV[2] == 'desc'
local start, count, cap = tonumber(ARGV[3]), tonumber(ARGV[4]), tonumber(ARGV[5])
local total = 0
for i = 6, #ARGV, 3 do
  local key = base .. ARGV[i + 1]
  if ARGV[i + 2] == 'l' then total = total + redis.call('LLEN', key) else total = total + redis.call('ZCARD', key) end
end
if total > cap then return {-1, total} end

-- Sorting by finish time (the default) takes completed and failed jobs' from their scores, which
-- BullMQ sets to finishedOn, instead of reading each job.
local scored = field == 'finishedOn'
local cand = {}
for i = 6, #ARGV, 3 do
  local state, key = ARGV[i], base .. ARGV[i + 1]
  if scored and (state == 'completed' or state == 'failed') then
    local ids = redis.call('ZREVRANGE', key, 0, -1, 'WITHSCORES')
    for j = 1, #ids, 2 do cand[#cand + 1] = {ids[j], state, score = tonumber(ids[j + 1])} end
  else
    local ids
    if ARGV[i + 2] == 'l' then ids = redis.call('LRANGE', key, 0, -1) else ids = redis.call('ZREVRANGE', key, 0, -1) end
    for _, id in ipairs(ids) do
      if string.sub(id, 1, 2) ~= '0:' then cand[#cand + 1] = {id, state} end
    end
  end
end

-- Jobs without a finish time sort after the finished ones either way (BullMQ clears finishedOn when
-- a job goes back to wait), so a page of finished jobs needs no other job read.
if scored then
  local done = {}
  for _, c in ipairs(cand) do
    if c.score then done[#done + 1] = {c.score, c[1], c[2], 0} end
  end
  if start + count <= #done then
    table.sort(done, before)
    local out = {#cand, #cand}
    for i = start + 1, start + count do
      out[#out + 1] = done[i][2]
      out[#out + 1] = done[i][3]
    end
    return out
  end
end

local rows = {}
for _, c in ipairs(cand) do
  local v, added = sortValue(field, base .. c[1], c[1], c[2], c.score)
  rows[#rows + 1] = {v, c[1], c[2], added}
end
table.sort(rows, before)

local out = {#rows, #rows}
for i = start + 1, math.min(#rows, start + count) do
  out[#out + 1] = rows[i][2]
  out[#out + 1] = rows[i][3]
end
return out
`

/**
 * One batch of a job filter: reads up to `limit` jobs of the states laid end to end, each in
 * Redis order (completed and failed newest first), from `at` jobs in, and keeps those that match.
 * The caller runs batches until it has read every job, so no one script reads more than `limit`
 * jobs or the spec's maxBytes of payloads: a payload filter ends its batch early at that budget,
 * and a payload larger than the whole budget is passed over unsearched so the next batch moves on.
 * KEYS[1] queue key prefix. ARGV: field ('' for read order), dir, at, limit, skip, keep, filter
 * spec (JSON), then (state, key suffix, 'l' for list or 'z' for sorted set) triples.
 * Returns {jobs in the states, jobs read, matches, then id, state, value, added for the matches
 * skip+1 to skip+keep in sort order}. A value is '' for none, else 'n' or 's' and the number or text.
 */
export const FILTER_JOBS = `${MATCH_LUA}${SORT_LUA}
local base = KEYS[1]
local field = ARGV[1]
desc = ARGV[2] == 'desc'
local at, limit, skip, keep = tonumber(ARGV[3]), tonumber(ARGV[4]), tonumber(ARGV[5]), tonumber(ARGV[6])
local spec = prepare(cjson.decode(ARGV[7]))
local total, cand = 0, {}
for i = 8, #ARGV, 3 do
  local state, key, list = ARGV[i], base .. ARGV[i + 1], ARGV[i + 2] == 'l'
  local n
  if list then n = redis.call('LLEN', key) else n = redis.call('ZCARD', key) end
  local from = math.max(0, at - total)
  if from < n and #cand < limit then
    local to = math.min(n, from + limit - #cand) - 1
    local ids
    if list then ids = redis.call('LRANGE', key, from, to) else ids = redis.call('ZREVRANGE', key, from, to) end
    for _, id in ipairs(ids) do cand[#cand + 1] = {id, state} end
  end
  total = total + n
end

local rows, read = {}, 0
for _, c in ipairs(cand) do
  local id, state = c[1], c[2]
  local jk = base .. id
  local hit = string.sub(id, 1, 2) ~= '0:' and matches(jk, id, spec)
  if spec.out then
    if read > 0 then break end
    spec.out = nil
  end
  read = read + 1
  if hit then
    if field == '' then rows[#rows + 1] = {nil, id, state, 0}
    else
      local v, added = sortValue(field, jk, id, state)
      rows[#rows + 1] = {v, id, state, added}
    end
  end
end
if field ~= '' then table.sort(rows, before) end

local out = {total, read, #rows}
for i = skip + 1, math.min(#rows, skip + keep) do
  local v = rows[i][1]
  out[#out + 1] = rows[i][2]
  out[#out + 1] = rows[i][3]
  if v == nil then out[#out + 1] = ''
  elseif type(v) == 'number' then out[#out + 1] = 'n' .. string.format('%.17g', v)
  else out[#out + 1] = 's' .. v end
  out[#out + 1] = rows[i][4]
end
return out
`

/**
 * Counts jobs that arrived in a tab since a time and match the filter, for the "N new jobs" pill.
 * KEYS[1] queue key prefix. ARGV: field (timestamp, processedOn or finishedOn), after (ms),
 * per-state cap, filter spec (JSON), then (key suffix, 'l' | 'z', ordered) triples. An ordered
 * state lists newest first by a time that is never earlier than \`field\`, so the scan stops at
 * the first job at or before \`after\`. Returns the count.
 */
export const FRESH_JOBS = `${MATCH_LUA}
local base, field, after, cap = KEYS[1], ARGV[1], tonumber(ARGV[2]), tonumber(ARGV[3])
local spec = prepare(cjson.decode(ARGV[4]))
local filtering = next(spec) ~= nil
local n = 0
for i = 5, #ARGV, 3 do
  local key, kind, ordered = base .. ARGV[i], ARGV[i + 1], ARGV[i + 2] == '1'
  local ids
  if kind == 'l' then ids = redis.call('LRANGE', key, 0, cap - 1)
  elseif ordered then
    -- Completed and failed are scored by finishedOn, no earlier than any of a job's times, so only
    -- jobs that finished after \`after\` can count.
    ids = redis.call('ZREVRANGEBYSCORE', key, '+inf', '(' .. after, 'LIMIT', 0, cap)
  else ids = redis.call('ZREVRANGE', key, 0, cap - 1) end
  for _, id in ipairs(ids) do
    local jk = base .. id
    local v = tonumber(redis.call('HGET', jk, field) or '')
    if v and v > after then
      if not filtering or matches(jk, id, spec) then n = n + 1 end
      if spec.out then return n end
    elseif ordered and (kind == 'l' or field ~= 'timestamp') then
      break
    end
  end
end
return n
`

/**
 * Failed jobs' fields for grouping them by error in Bullship (see fingerprint.ts), which keeps
 * the pattern matching out of Redis. KEYS[1] queue key prefix; ARGV[1] the most name characters,
 * then job ids. Returns per id: its reason's first line that isn't blank, cut to 300 bytes ('' for
 * none), finishedOn, name, attempts made (atm, or attemptsMade, which BullMQ before 5 wrote) and
 * opts.attempts ('' when missing).
 */
export const FAILED_REASONS = `
local maxName = tonumber(ARGV[1])
local out = {}
for i = 2, #ARGV do
  local f = redis.call('HMGET', KEYS[1] .. ARGV[i], 'failedReason', 'finishedOn', 'name', 'atm', 'opts', 'attemptsMade')
  local name = f[3] or ''
  if #name > maxName then name = string.sub(name, 1, maxName) .. '…' end
  local reason = f[1] or ''
  local from = string.find(reason, '%S') or 1
  out[#out + 1] = string.match(string.sub(reason, from, from + 299), '[^\\n]*')
  out[#out + 1] = f[2] or ''
  out[#out + 1] = name
  out[#out + 1] = f[4] or f[6] or ''
  out[#out + 1] = string.match(f[5] or '', '"attempts"%s*:%s*(%d+)') or ''
end
return out
`

/**
 * Counts job names among the newest ARGV[1] jobs of each state, for the Name filter.
 * KEYS[1] queue key prefix; ARGV[2..] (key suffix, 'l' | 'z') pairs. Returns name, count pairs.
 */
export const JOB_NAMES = `
local base, limit = KEYS[1], tonumber(ARGV[1])
local counts, order = {}, {}
for i = 2, #ARGV, 2 do
  local key = base .. ARGV[i]
  local ids
  if ARGV[i + 1] == 'l' then ids = redis.call('LRANGE', key, 0, limit - 1) else ids = redis.call('ZREVRANGE', key, 0, limit - 1) end
  for _, id in ipairs(ids) do
    local name = redis.call('HGET', base .. id, 'name')
    if name then
      if not counts[name] then counts[name] = 0; order[#order + 1] = name end
      counts[name] = counts[name] + 1
    end
  end
end
local out = {}
for _, name in ipairs(order) do out[#out + 1] = name; out[#out + 1] = counts[name] end
return out
`

/**
 * The Workers tab: who ran what, from each job's processedBy ("pb", set when the worker has a
 * name option). KEYS[1] queue key prefix. ARGV: hourFrom, stripFrom, slotMs, slots, cap per
 * state, active cap, sample jobs per strip block. Reads at most `cap` of the newest completed
 * and failed jobs since hourFrom and returns per-worker counts and strip blocks as JSON, never
 * the jobs themselves. `since` moves later when Redis no longer holds the whole hour.
 */
export const WORKER_ACTIVITY = `
local hourFrom, stripFrom, slotMs, slots = tonumber(ARGV[1]), tonumber(ARGV[2]), tonumber(ARGV[3]), tonumber(ARGV[4])
local cap, activeCap, per = tonumber(ARGV[5]), tonumber(ARGV[6]), tonumber(ARGV[7])
local W, since, last = {}, hourFrom, nil
local function worker(pb)
  local x = W[pb]
  if not x then x = { c = 0, f = 0, b = {} } W[pb] = x end
  return x
end
-- Both lists must cover the same span, so first find where the shorter one starts.
local read = {}
for _, state in ipairs({ 'completed', 'failed' }) do
  local key = KEYS[1] .. state
  local ids = redis.call('ZREVRANGEBYSCORE', key, '+inf', hourFrom, 'WITHSCORES', 'LIMIT', 0, cap)
  local oldest = redis.call('ZRANGE', key, 0, 0, 'WITHSCORES')
  if #ids >= cap * 2 then
    local s = tonumber(ids[#ids])
    if s > since then since = s end
  elseif oldest[2] and tonumber(oldest[2]) > since then
    since = tonumber(oldest[2])
  end
  read[state] = ids
end
for _, state in ipairs({ 'completed', 'failed' }) do
  local ids, failed = read[state], state == 'failed'
  for i = 1, #ids, 2 do
    local id, at = ids[i], tonumber(ids[i + 1])
    if at < since then break end
    local f = redis.call('HMGET', KEYS[1] .. id, 'pb', 'name')
    local pb = f[1] or ''
    if not last or at > last[2] then last = { pb, at } end
    local x = worker(pb)
    if failed then x.f = x.f + 1 else x.c = x.c + 1 end
    if at >= stripFrom then
      local s = math.min(slots - 1, math.floor((at - stripFrom) / slotMs))
      local b = x.b[s + 1]
      if not b then b = { s, 0, 0, {} } x.b[s + 1] = b end
      if failed then b[3] = b[3] + 1 else b[2] = b[2] + 1 end
      if #b[4] < per then table.insert(b[4], { id, f[2] or '', failed and 1 or 0 }) end
    end
  end
end
if not last then
  for _, state in ipairs({ 'completed', 'failed' }) do
    local newest = redis.call('ZREVRANGE', KEYS[1] .. state, 0, 0, 'WITHSCORES')
    if newest[1] and (not last or tonumber(newest[2]) > last[2]) then
      last = { redis.call('HGET', KEYS[1] .. newest[1], 'pb') or '', tonumber(newest[2]) }
    end
  end
end
local workers = {}
for pb, x in pairs(W) do
  local blocks = {}
  for s = 1, slots do if x.b[s] then table.insert(blocks, x.b[s]) end end
  table.insert(workers, { pb, x.c, x.f, blocks })
end
local active = {}
for _, id in ipairs(redis.call('LRANGE', KEYS[1] .. 'active', 0, activeCap - 1)) do
  local f = redis.call('HMGET', KEYS[1] .. id, 'pb', 'name', 'processedOn')
  table.insert(active, { id, f[1] or '', f[2] or '', tonumber(f[3]) or 0 })
end
return cjson.encode({ since = since, workers = workers, active = active, last = last or false })
`

/**
 * The Schedulers tab's last runs. A scheduler's jobs have ids "repeat:<scheduler id>:<millis>".
 * KEYS[1] queue key prefix. ARGV: jobs to read per state (newest first), runs kept per
 * scheduler, max reason chars. Returns JSON { [scheduler id]: [[id, failed, finishedOn,
 * processedOn, reason], ...] } with at most that many runs per state, never job data.
 */
export const SCHEDULER_RUNS = `
local cap, per, maxReason = tonumber(ARGV[1]), tonumber(ARGV[2]), tonumber(ARGV[3])
local out, seen = {}, {}
for _, state in ipairs({ 'completed', 'failed' }) do
  local failed = state == 'failed'
  local counted = {}
  for _, id in ipairs(redis.call('ZREVRANGE', KEYS[1] .. state, 0, cap - 1)) do
    local sid = string.match(id, '^repeat:(.+):%d+$')
    if sid and (counted[sid] or 0) < per then
      counted[sid] = (counted[sid] or 0) + 1
      local f = redis.call('HMGET', KEYS[1] .. id, 'finishedOn', 'processedOn', 'failedReason')
      local reason = ''
      if failed and f[3] then reason = string.sub(string.match(f[3], '^%s*([^\\n]*)') or '', 1, maxReason) end
      if not out[sid] then out[sid] = {} seen[#seen + 1] = sid end
      table.insert(out[sid], { id, failed and 1 or 0, tonumber(f[1]) or 0, tonumber(f[2]) or 0, reason })
    end
  end
end
if #seen == 0 then return '{}' end
return cjson.encode(out)
`

/**
 * Finds a queue's flow roots: parents with no parent of their own. KEYS[1] queue prefix
 * ("bull:<queue>:"). ARGV[1] max waiting-children parents read; ARGV[2] jobs read at the end of
 * each of active, wait, paused, prioritized and delayed, where a parent goes once its children are
 * done; ARGV[3] newest completed and failed jobs read (each); ARGV[4] and ARGV[5] the lowest
 * finish time to read in completed and failed ('' reads the newest ARGV[3]); ARGV[6] a JSON array
 * of ids found as roots before, each checked again wherever it is now. A job that is not waiting
 * for children is a parent when it has any dependency key.
 * Returns JSON { r = [[id, state, timestamp, finishedOn], ...], n = jobs read, c, f = newest
 * finish time read in completed and failed ('' when none) }, state being waiting-children,
 * queued (any of the five lists), completed or failed. Finished roots older than the newest
 * ARGV[3] of their set are left out.
 */
export const FLOW_ROOTS = `
local base = KEYS[1]
local runCap, listCap, finCap = tonumber(ARGV[1]), tonumber(ARGV[2]), tonumber(ARGV[3])
local out, seen, n = {}, {}, 0
local function add(id, state, ts, fin)
  seen[id] = true
  out[#out + 1] = { id, state, tonumber(ts) or 0, tonumber(fin) or 0 }
end
-- A parent that is not waiting for children: one of its dependency keys exists.
local function parentRoot(id, state)
  n = n + 1
  local k = base .. id
  if redis.call('EXISTS', k .. ':processed', k .. ':dependencies', k .. ':unsuccessful', k .. ':failed') == 0 then return end
  local f = redis.call('HMGET', k, 'parentKey', 'timestamp', 'finishedOn')
  if f[2] and (not f[1] or f[1] == '') then add(id, state, f[2], f[3]) end
end

for _, id in ipairs(redis.call('ZRANGE', base .. 'waiting-children', 0, runCap - 1)) do
  n = n + 1
  local f = redis.call('HMGET', base .. id, 'parentKey', 'timestamp')
  if not f[1] or f[1] == '' then add(id, 'waiting-children', f[2], 0) end
end

local marks, cutoff = {}, {}
for i, state in ipairs({ 'completed', 'failed' }) do
  local key, after = base .. state, ARGV[3 + i]
  local ids
  if after == '' then ids = redis.call('ZREVRANGE', key, 0, finCap - 1, 'WITHSCORES')
  else ids = redis.call('ZREVRANGEBYSCORE', key, '+inf', after, 'WITHSCORES', 'LIMIT', 0, finCap) end
  marks[i] = ids[2] or ''
  for j = 1, #ids, 2 do if not seen[ids[j]] then parentRoot(ids[j], state) end end
  local edge = redis.call('ZREVRANGE', key, finCap - 1, finCap - 1, 'WITHSCORES')
  cutoff[state] = tonumber(edge[2]) or -math.huge
end

-- BullMQ moves a parent whose children are done to the right end of wait (or to prioritized or
-- delayed), and a worker takes it from there.
local windows = {
  { 'LRANGE', 'active', 0, listCap - 1 },
  { 'LRANGE', 'wait', -listCap, -1 },
  { 'LRANGE', 'paused', -listCap, -1 },
  { 'ZRANGE', 'prioritized', 0, listCap - 1 },
  { 'ZRANGE', 'delayed', 0, listCap - 1 },
}
for _, w in ipairs(windows) do
  for _, id in ipairs(redis.call(w[1], base .. w[2], w[3], w[4])) do
    if not seen[id] then parentRoot(id, 'queued') end
  end
end

for _, id in ipairs(cjson.decode(ARGV[6])) do
  if not seen[id] then
    n = n + 1
    local f = redis.call('HMGET', base .. id, 'parentKey', 'timestamp', 'finishedOn')
    if f[2] and (not f[1] or f[1] == '') then
      if redis.call('ZSCORE', base .. 'waiting-children', id) then add(id, 'waiting-children', f[2], 0)
      else
        local state = 'queued'
        for _, s in ipairs({ 'completed', 'failed' }) do
          local score = redis.call('ZSCORE', base .. s, id)
          if score then state = tonumber(score) >= cutoff[s] and s or nil break end
        end
        if state then add(id, state, f[2], state == 'queued' and 0 or f[3]) end
      end
    end
  end
end
return cjson.encode({ r = out, n = n, c = marks[1], f = marks[2] })
`

/**
 * Walks one flow, depth first. KEYS[1] root job key. ARGV[1] key prefix ("bull"), ARGV[2] max
 * nodes, ARGV[3] children above which a parent's children are summed per queue and job name
 * instead of listed (per queue alone when that makes more than ARGV[3] groups), ARGV[4] max
 * children read for those sums: the rest are counted (SCARD, HLEN, ZCARD), not read, so a parent
 * with a million children costs no more than one with ARGV[4]. Failed children are read first.
 * Each node: { k, q, id, n, ts, p, f, a, at, s, r, d, pi, l, fl, dl, df, g }: key, queue, id,
 * name, timestamp, processedOn, finishedOn, attemptsMade, max attempts, state, first line of the
 * reason, depth, parent index (0 for the root), which parent list it is in (u unprocessed,
 * p processed, i ignored, f failed), failure flags, delay, BullMQ's deferred failure (defa: a
 * child with failParentOnFailure failed, so the job fails when a worker takes it), and fan-out
 * groups { q, n, c, done, run, fail, s, e, ps, id, x }: queue ('' for the children not read), job
 * name ('' for mixed names), count, done, running, failed, earliest added, latest finished,
 * earliest started, the id when it is one job, and x = { u = , f = } the first failed child read
 * that its parent still waits for (u) or that failed the parent (f), as a node without k, d, pi.
 */
export const FLOW_TREE = `
local prefix = ARGV[1]
local maxNodes = tonumber(ARGV[2])
local fanout = tonumber(ARGV[3])
local groupMax = tonumber(ARGV[4])
local plen = #prefix + 2

local function split(key)
  local rest = string.sub(key, plen)
  local c = string.find(rest, ':', 1, true)
  if not c then return nil end
  return string.sub(rest, 1, c - 1), string.sub(rest, c + 1)
end

local function stateOf(base, id, p, f)
  if redis.call('ZSCORE', base .. 'completed', id) then return 'completed' end
  if redis.call('ZSCORE', base .. 'failed', id) then return 'failed' end
  if redis.call('ZSCORE', base .. 'waiting-children', id) then return 'waiting-children' end
  if redis.call('ZSCORE', base .. 'delayed', id) then return 'delayed' end
  if p ~= '' and f == '' then
    -- processedOn stays set after a retry, so check the active list (LPOS needs Redis 6.0.6).
    local r = redis.pcall('LPOS', base .. 'active', id)
    if type(r) == 'table' and r.err then return 'active' end
    if r then return 'active' end
  end
  return 'waiting'
end

-- The fields of one job hash a node shows.
local function fill(node, key, base, id)
  local h = redis.call('HMGET', key, 'name', 'timestamp', 'processedOn', 'finishedOn', 'atm', 'opts', 'failedReason', 'parent', 'delay', 'defa', 'attemptsMade')
  -- BullMQ before 5 wrote attemptsMade instead of atm.
  h[5] = h[5] or h[11]
  if not h[1] then
    node.s = 'missing'
    node.n = ''
    return node
  end
  local p, f = h[3] or '', h[4] or ''
  node.n = h[1]
  node.ts = tonumber(h[2]) or 0
  node.p = tonumber(p) or 0
  node.f = tonumber(f) or 0
  node.a = tonumber(h[5]) or 0
  node.dl = tonumber(h[9]) or 0
  node.s = stateOf(base, id, p, f)
  if h[10] and h[10] ~= '' then node.df = string.sub(h[10], 1, 300) end
  if h[7] and h[7] ~= '' then
    local nl = string.find(h[7], '\\n', 1, true)
    node.r = string.sub(h[7], 1, math.min(nl and nl - 1 or #h[7], 300))
  end
  if h[6] then
    local ok, o = pcall(cjson.decode, h[6])
    if ok and type(o) == 'table' and type(o.attempts) == 'number' then node.at = o.attempts end
  end
  if h[8] then
    local ok, o = pcall(cjson.decode, h[8])
    if ok and type(o) == 'table' then
      local fl = ''
      for _, flag in ipairs({ 'fpof', 'idof', 'rdof', 'cpof' }) do if o[flag] then fl = fl .. flag .. ' ' end end
      node.fl = fl
    end
  end
  return node
end

-- Up to max members of a set or hash, by SSCAN or HSCAN, without the hash values when Redis 7.4+ allows.
local function scan(cmd, key, max, list, tag)
  local cursor, got, seen = '0', 0, {}
  repeat
    local r
    if cmd == 'HSCAN' then
      r = redis.pcall('HSCAN', key, cursor, 'COUNT', 100, 'NOVALUES')
      if type(r) == 'table' and r.err then
        r = redis.call('HSCAN', key, cursor, 'COUNT', 100)
        local keys = {}
        for i = 1, #r[2], 2 do keys[#keys + 1] = r[2][i] end
        r[2] = keys
      end
    else
      r = redis.call('SSCAN', key, cursor, 'COUNT', 100)
    end
    cursor = r[1]
    for _, k in ipairs(r[2]) do
      if got < max and not seen[k] then
        seen[k] = true
        got = got + 1
        list[#list + 1] = { k, tag }
      end
    end
  until cursor == '0' or got >= max
  return got
end

-- A parent's children: every one when there are at most fanout, else up to groupMax, failed ones
-- first. Returns the list and, per parent list, how many were not read.
local function children(key)
  local sizes = {
    u = redis.call('SCARD', key .. ':dependencies'),
    p = redis.call('HLEN', key .. ':processed'),
    i = redis.call('HLEN', key .. ':failed'),
    f = redis.call('ZCARD', key .. ':unsuccessful'),
  }
  local total = sizes.u + sizes.p + sizes.i + sizes.f
  local list = {}
  if total <= fanout then
    for _, k in ipairs(redis.call('SMEMBERS', key .. ':dependencies')) do list[#list + 1] = { k, 'u' } end
    for _, k in ipairs(redis.call('HKEYS', key .. ':processed')) do list[#list + 1] = { k, 'p' } end
    for _, k in ipairs(redis.call('HKEYS', key .. ':failed')) do list[#list + 1] = { k, 'i' } end
    for _, k in ipairs(redis.call('ZRANGE', key .. ':unsuccessful', 0, -1)) do list[#list + 1] = { k, 'f' } end
    return list, nil
  end
  local left = groupMax
  local read = { u = 0, p = 0, i = 0, f = 0 }
  if left > 0 and sizes.f > 0 then
    for _, k in ipairs(redis.call('ZRANGE', key .. ':unsuccessful', 0, left - 1)) do list[#list + 1] = { k, 'f' } end
    read.f = #list
    left = groupMax - #list
  end
  if left > 0 and sizes.i > 0 then read.i = scan('HSCAN', key .. ':failed', left, list, 'i') left = left - read.i end
  if left > 0 and sizes.u > 0 then read.u = scan('SSCAN', key .. ':dependencies', left, list, 'u') left = left - read.u end
  if left > 0 and sizes.p > 0 then read.p = scan('HSCAN', key .. ':processed', left, list, 'p') end
  return list, { u = sizes.u - read.u, p = sizes.p - read.p, i = sizes.i - read.i, f = sizes.f - read.f }
end

local function group(groups, order, q, name, id)
  local gk = q .. '\\0' .. name
  local g = groups[gk]
  if not g then
    g = { q = q, n = name, c = 0, done = 0, run = 0, fail = 0, s = 0, e = 0, ps = 0, id = id }
    groups[gk] = g
    order[#order + 1] = gk
  end
  return g
end

local nodes = {}
local truncated = false
local stack = { { KEYS[1], 0, 0, '' } }
while #stack > 0 do
  local item = table.remove(stack)
  if #nodes >= maxNodes then truncated = true break end
  local key = item[1]
  local q, id = split(key)
  if q then
    local base = prefix .. ':' .. q .. ':'
    local node = fill({ k = key, q = q, id = id, d = item[2], pi = item[3], l = item[4] }, key, base, id)
    nodes[#nodes + 1] = node
    local index = #nodes
    local kids, rest = children(key)
    if rest then
      local groups, order = {}, {}
      for i = 1, #kids do
        local ck, list = kids[i][1], kids[i][2]
        local cq, cid = split(ck)
        local cbase = prefix .. ':' .. (cq or '') .. ':'
        local ch = redis.call('HMGET', ck, 'name', 'processedOn', 'finishedOn', 'timestamp')
        local cp, cf, cts = tonumber(ch[2]) or 0, tonumber(ch[3]) or 0, tonumber(ch[4]) or 0
        local st = 'failed'
        if list == 'p' then st = 'completed'
        elseif list == 'u' and cq then st = stateOf(cbase, cid, ch[2] or '', ch[3] or '') end
        local g = group(groups, order, cq or '', ch[1] or '?', cid)
        g.c = g.c + 1
        if g.c > 1 then g.id = nil end
        if st == 'completed' then g.done = g.done + 1
        elseif st == 'active' then g.run = g.run + 1
        elseif st == 'failed' then g.fail = g.fail + 1 end
        if cts > 0 and (g.s == 0 or cts < g.s) then g.s = cts end
        if cf > g.e then g.e = cf end
        if cp > 0 and (g.ps == 0 or cp < g.ps) then g.ps = cp end
        -- A failed child still in dependencies holds its parent; one in unsuccessful failed it.
        if st == 'failed' and cq and (list == 'u' or list == 'f') then
          g.x = g.x or {}
          if not g.x[list] then g.x[list] = fill({ q = cq, id = cid, l = list }, ck, cbase, cid) end
        end
      end
      -- Unique names (one per order, say) make a group per child: sum them per queue instead.
      if #order > fanout then
        local byQueue, qorder = {}, {}
        for _, gk in ipairs(order) do
          local g = groups[gk]
          local m = group(byQueue, qorder, g.q, '', g.id)
          m.c = m.c + g.c
          if m.c > 1 then m.id = nil end
          m.done, m.run, m.fail = m.done + g.done, m.run + g.run, m.fail + g.fail
          if g.s > 0 and (m.s == 0 or g.s < m.s) then m.s = g.s end
          if g.e > m.e then m.e = g.e end
          if g.ps > 0 and (m.ps == 0 or g.ps < m.ps) then m.ps = g.ps end
          if g.x then
            m.x = m.x or {}
            m.x.u = m.x.u or g.x.u
            m.x.f = m.x.f or g.x.f
          end
        end
        groups, order = byQueue, qorder
      end
      local unread = rest.u + rest.p + rest.i + rest.f
      if unread > 0 then
        local g = group(groups, order, '', '…', nil)
        g.c = unread
        g.done = rest.p
        g.fail = rest.i + rest.f
      end
      local list = {}
      for _, gk in ipairs(order) do list[#list + 1] = groups[gk] end
      node.g = list
    else
      for i = #kids, 1, -1 do stack[#stack + 1] = { kids[i][1], item[2] + 1, index, kids[i][2] } end
    end
  end
end
return cjson.encode({ nodes = nodes, truncated = truncated })
`

/**
 * Alerts: the times (ms) of stalled events in a queue's event stream since ARGV[1] (ms), reading at
 * most ARGV[2] entries, so a long stream cannot block Redis. Stalled events are rare, so the list is short.
 */
export const STALLED_EVENTS = `
local cursor, budget = ARGV[1] .. '-0', tonumber(ARGV[2])
local out = {}
while budget > 0 do
  local entries = redis.call('XRANGE', KEYS[1], cursor, '+', 'COUNT', math.min(1000, budget))
  if #entries == 0 then break end
  budget = budget - #entries
  for _, e in ipairs(entries) do
    local f = e[2]
    for i = 1, #f, 2 do
      if f[i] == 'event' then
        if f[i + 1] == 'stalled' then out[#out + 1] = tonumber(string.match(e[1], '^(%d+)')) end
        break
      end
    end
  end
  cursor = '(' .. entries[#entries][1]
end
return out
`

/**
 * A job's state. KEYS[1] queue key prefix ("bull:<queue>:"), ARGV[1] the job id, then pairs of
 * (state key, 1 for a list or 0 for a sorted set) in the order to look. Returns the 1-based index
 * of the first pair that holds the id, or 0. LPOS stops at the id and ZSCORE is one lookup, where
 * BullMQ's getState for a Redis older than 6.0.6 copies the whole wait list into Lua.
 */
export const JOB_STATE = `
local id = ARGV[1]
for i = 2, #ARGV, 2 do
  local key = KEYS[1] .. ARGV[i]
  local found
  if ARGV[i + 1] == '1' then found = redis.call('LPOS', key, id) else found = redis.call('ZSCORE', key, id) end
  if found then return i / 2 end
end
return 0
`

/**
 * Alerts: how many of a queue's jobs failed since ARGV[1] (ms), whatever removeOnFail keeps.
 * KEYS: failed, events, metrics:failed, metrics:failed:data. ARGV[2] now (ms), ARGV[3] the most
 * event-stream entries to read.
 *
 * BullMQ removes the oldest failed jobs first (by count or age), so a failed set that still holds
 * a job from before the window holds every one inside it: its count is exact, and nothing else is
 * read. Otherwise removeOnFail may have dropped some, and the count is the largest of the failed
 * set's, the "failed" events in the stream since then (BullMQ adds one for each job that fails
 * for good, kept or not), and BullMQ's per-minute failed metrics for the whole minutes since then.
 * Each is a lower bound: the stream is trimmed too, and metrics are off unless workers turn them on.
 */
export const FAILED_COUNT = `
local since, now, budget = tonumber(ARGV[1]), tonumber(ARGV[2]), tonumber(ARGV[3])
local n = redis.call('ZCOUNT', KEYS[1], since, '+inf')
if redis.call('ZCOUNT', KEYS[1], '-inf', '(' .. since) > 0 then return n end

local events, cursor = 0, since .. '-0'
while budget > 0 do
  local entries = redis.call('XRANGE', KEYS[2], cursor, '+', 'COUNT', math.min(1000, budget))
  if #entries == 0 then break end
  budget = budget - #entries
  for _, e in ipairs(entries) do
    local f = e[2]
    for i = 1, #f, 2 do
      if f[i] == 'event' then
        if f[i + 1] == 'failed' then events = events + 1 end
        break
      end
    end
  end
  cursor = '(' .. entries[#entries][1]
end

-- BullMQ's data list starts with the minute before prevTS; prevTS's own minute is count - prevCount.
local metrics = 0
local meta = redis.call('HMGET', KEYS[3], 'count', 'prevTS', 'prevCount')
if meta[2] then
  local prevMin = math.floor(tonumber(meta[2]) / 60000)
  local first = math.floor(since / 60000) + 1
  if prevMin >= first and prevMin <= math.floor(now / 60000) then
    metrics = tonumber(meta[1] or 0) - tonumber(meta[3] or 0)
    if prevMin > first then
      for _, v in ipairs(redis.call('LRANGE', KEYS[4], 0, prevMin - first - 1)) do
        metrics = metrics + (tonumber(v) or 0)
      end
    end
  end
end
return math.max(n, events, metrics)
`

/**
 * Alerts: the newest entry id of each event stream in KEYS, '' for one with no entries, so the next
 * check can ask Redis which queues changed since (XREAD) instead of reading every queue again.
 */
export const LAST_EVENTS = `
local out = {}
for i, key in ipairs(KEYS) do
  local e = redis.call('XREVRANGE', key, '+', '-', 'COUNT', 1)[1]
  out[i] = e and e[1] or ''
end
return out
`

/**
 * History: one 15-second reading of a queue. KEYS[1] queue key prefix ("bull:<queue>:"),
 * ARGV[1] the previous reading's end (exclusive), ARGV[2] this one's end (ms), ARGV[3] the most
 * jobs to sample per state, ARGV[4] a minute boundary inside the window (or 0), ARGV[5] where the
 * late jobs to count start (exclusive, or 0 for none), ARGV[6] where the window's last stretch starts.
 *
 * For completed and failed: how many jobs finished in the window and before the boundary, BullMQ's
 * metrics counter (-1 when metrics are off), the finish time of the oldest job Redis still keeps and
 * how many it keeps, how many of up to ARGV[3] jobs evenly spaced through the window by rank are
 * sampled (ZRANGE by index is O(log N), so a busy minute costs the same as a quiet one), the jobs
 * kept from ARGV[5] to the window's start, and those from ARGV[6] to its end.
 * Returns {completed n, n before, counter, oldest kept, kept, k, late, tail, the same eight for failed, waiting, oldest
 * ready time, the newest event's id ('' without an event stream), then k × (timestamp, processedOn,
 * finishedOn, delay, atm) for completed, then failed}.
 *
 * Redis services that bill per command (Upstash) count every redis.call, so the script makes as few
 * as it can: an empty list is not read, and the sampled ids of a short window come from one ZRANGE.
 */
export const HISTORY_READING = `
local base, from, to, cap, edge = KEYS[1], ARGV[1], ARGV[2], tonumber(ARGV[3]), tonumber(ARGV[4])
local lateFrom, tailFrom = tonumber(ARGV[5]), ARGV[6]
${OLDEST_LUA}
local head, rows = {}, {}
-- The newest event this reading covers: anything written after it is a change next time.
local last = redis.call('XREVRANGE', base .. 'events', '+', '-', 'COUNT', 1)[1]
for _, state in ipairs({'completed', 'failed'}) do
  local key = base .. state
  local n = redis.call('ZCOUNT', key, '(' .. from, to)
  local before = 0
  if n > 0 and edge > 0 then before = redis.call('ZCOUNT', key, '(' .. from, '(' .. edge) end
  local counter = redis.call('HGET', base .. 'metrics:' .. state, 'count')
  local k = math.min(n, cap)
  head[#head + 1] = n
  head[#head + 1] = before
  head[#head + 1] = counter and tonumber(counter) or -1
  head[#head + 1] = tonumber(redis.call('ZRANGE', key, 0, 0, 'WITHSCORES')[2]) or 0
  head[#head + 1] = redis.call('ZCARD', key)
  head[#head + 1] = k
  -- Jobs stamped by a worker whose clock is behind arrive after the window their finishedOn is in:
  -- the jobs now kept from lateFrom to the window's start, and those in the window's last stretch,
  -- which the next reading compares with.
  head[#head + 1] = lateFrom > 0 and redis.call('ZCOUNT', key, '(' .. lateFrom, from) or 0
  head[#head + 1] = redis.call('ZCOUNT', key, '(' .. tailFrom, to)
  if k > 0 then
    local first = redis.call('ZCOUNT', key, '-inf', from)
    local ids = n <= 4 * cap and redis.call('ZRANGE', key, first, first + n - 1) or nil
    for i = 0, k - 1 do
      local at = math.floor(i * n / k)
      local id
      if ids then id = ids[at + 1] else id = redis.call('ZRANGE', key, first + at, first + at)[1] end
      local f = id and redis.call('HMGET', base .. id, 'timestamp', 'processedOn', 'finishedOn', 'delay', 'atm', 'opts', 'attemptsMade') or {}
      f[5] = f[5] or f[7]
      -- BullMQ sets the hash's delay to 0 when it promotes a delayed job; opts keeps the delay asked for.
      local delay = tonumber(f[4]) or 0
      if f[6] and #f[6] < 65536 then delay = math.max(delay, tonumber(string.match(f[6], '"delay":(%d+)')) or 0) end
      f[4] = delay
      for j = 1, 5 do rows[#rows + 1] = tonumber(f[j]) or 0 end
    end
  end
end
local lengths = {wait = redis.call('LLEN', base .. 'wait'), paused = redis.call('LLEN', base .. 'paused')}
local waiting = lengths.wait + lengths.paused + redis.call('ZCARD', base .. 'prioritized')
local oldest = oldestReady(base)
head[#head + 1] = waiting
head[#head + 1] = oldest
head[#head + 1] = last and last[1] or ''
for _, v in ipairs(rows) do head[#head + 1] = v end
return head
`
