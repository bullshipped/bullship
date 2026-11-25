// Lua scripts run inside Redis so large job fields are measured or truncated there and never
// reach this process in full. Each returns flat arrays to keep decoding allocation-free.

/**
 * Summaries for a list of job ids.
 * KEYS[1] queue key prefix ("bull:<queue>:"), ARGV[1] max failedReason chars, ARGV[2..] ids.
 * Per job: id, name, timestamp, processedOn, finishedOn, atm, delay, priority, progress,
 *          failedReason (truncated), strlen(data), attempts — or a single false when missing.
 */
export const JOB_SUMMARIES = `
local prefix = KEYS[1]
local maxReason = tonumber(ARGV[1])
local out = {}
for i = 2, #ARGV do
  local id = ARGV[i]
  local key = prefix .. id
  local f = redis.call('HMGET', key, 'name', 'timestamp', 'processedOn', 'finishedOn', 'atm', 'delay', 'priority', 'progress', 'failedReason', 'opts')
  if f[1] == false and f[2] == false then
    out[#out + 1] = {id}
  else
    local reason = f[9]
    if reason and #reason > maxReason then reason = string.sub(reason, 1, maxReason) end
    local progress = f[8]
    if progress and #progress > 200 then progress = string.sub(progress, 1, 200) end
    local attempts = ''
    if f[10] and #f[10] < 65536 then
      local ok, opts = pcall(cjson.decode, f[10])
      if ok and type(opts) == 'table' and opts['attempts'] then attempts = tostring(opts['attempts']) end
    end
    out[#out + 1] = {id, f[1] or '', f[2] or '0', f[3] or '', f[4] or '', f[5] or '0', f[6] or '0', f[7] or '0', progress or '', reason or '', redis.call('HSTRLEN', key, 'data'), attempts}
  end
end
return out
`

/**
 * One job with every large field truncated to ARGV[1] bytes.
 * KEYS[1] job key, KEYS[2] logs key.
 * Returns: found(0/1), then [value, fullLength] pairs for data, opts, returnvalue, failedReason,
 * then name, timestamp, processedOn, finishedOn, atm, ats, delay, priority, progress, parentKey,
 * logCount, the number of stored stack traces (-1 when unparsable), and [trace, fullLength]
 * pairs for the newest 10 traces (BullMQ stores one per failed attempt), each cut to 16 KB.
 */
export const JOB_DETAIL = `
local key = KEYS[1]
local max = tonumber(ARGV[1])
if redis.call('EXISTS', key) == 0 then return {0} end
local out = {1}
for _, field in ipairs({'data', 'opts', 'returnvalue', 'failedReason'}) do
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
local f = redis.call('HMGET', key, 'name', 'timestamp', 'processedOn', 'finishedOn', 'atm', 'ats', 'delay', 'priority', 'progress', 'parentKey')
for i = 1, 10 do out[#out + 1] = f[i] or '' end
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
 * Finds one job's runs in the queue's event stream, so earlier attempts get times too (the job
 * hash only keeps the latest attempt's processedOn/finishedOn). KEYS[1] events stream,
 * ARGV[1] job id, ARGV[2] start id, ARGV[3] end id, ARGV[4] max entries to read.
 * Returns [streamFirstMs, runStart, runEnd, runStart, runEnd, ...] in order; only this job's
 * entries leave Redis. A run ends on completed, failed or delayed (a retry); a run that ended
 * any other way (stalled, moved back to wait) does not count as an attempt and is dropped.
 * runEnd is 0 for a run still going. streamFirstMs is 0 for an empty stream.
 */
export const JOB_RUNS = `
local job, cursor, stop, budget = ARGV[1], ARGV[2], ARGV[3], tonumber(ARGV[4])
local first = redis.call('XRANGE', KEYS[1], '-', '+', 'COUNT', 1)
local out = {0}
if #first > 0 then out[1] = tonumber(string.match(first[1][1], '^(%d+)')) end
local open = nil
while budget > 0 do
  local entries = redis.call('XRANGE', KEYS[1], cursor, stop, 'COUNT', math.min(500, budget))
  if #entries == 0 then break end
  budget = budget - #entries
  for _, e in ipairs(entries) do
    local f = e[2]
    local event, id = nil, nil
    for i = 1, #f, 2 do
      if f[i] == 'event' then event = f[i + 1] elseif f[i] == 'jobId' then id = f[i + 1] end
    end
    if id == job then
      local at = tonumber(string.match(e[1], '^(%d+)'))
      if event == 'active' then
        open = at
      elseif open and (event == 'completed' or event == 'failed' or event == 'delayed') then
        out[#out + 1] = open
        out[#out + 1] = at
        open = nil
      elseif open and event ~= 'progress' then
        open = nil
      end
    end
  end
  cursor = '(' .. entries[#entries][1]
end
if open then
  out[#out + 1] = open
  out[#out + 1] = 0
end
return out
`

/**
 * Backlog facts for one queue's health overview. KEYS[1] queue key prefix, ARGV[1] newest
 * waiting jobs to sample. Returns [oldestWaitingTs, sampled, oldestSampledTs, lastFinishedMs,
 * nextSchedulerMs]; 0 means unknown. Reads a handful of keys, never whole lists.
 */
export const QUEUE_BACKLOG = `
local base = KEYS[1]
local function ts(id)
  if not id then return 0 end
  return tonumber(redis.call('HGET', base .. id, 'timestamp') or 0) or 0
end
-- BullMQ pushes new jobs on the left, so the oldest waiting job is at the right end.
local oldest = ts(redis.call('LINDEX', base .. 'wait', -1))
local newest = redis.call('LRANGE', base .. 'wait', 0, tonumber(ARGV[1]) - 1)
local sampledTs = ts(newest[#newest])
local last = 0
for _, set in ipairs({'completed', 'failed'}) do
  local top = redis.call('ZREVRANGE', base .. set, 0, 0, 'WITHSCORES')
  if top[2] then last = math.max(last, tonumber(top[2])) end
end
local nextRun = redis.call('ZRANGE', base .. 'repeat', 0, 0, 'WITHSCORES')
return {oldest, #newest, sampledTs, last, tonumber(nextRun[2] or 0)}
`

/**
 * Filters job ids by name and/or a plain-text match inside data, in Redis.
 * KEYS[1] queue key prefix, ARGV[1] name needle (lowercase, '' = any), ARGV[2] data needle
 * ('' = any), ARGV[3..] ids. Returns the matching ids.
 */
export const FILTER_JOBS = `
local prefix = KEYS[1]
local nameNeedle = ARGV[1]
local dataNeedle = ARGV[2]
local out = {}
for i = 3, #ARGV do
  local id = ARGV[i]
  local key = prefix .. id
  local ok = true
  if nameNeedle ~= '' or dataNeedle ~= '' then
    local name = redis.call('HGET', key, 'name')
    if not name then
      ok = false
    elseif nameNeedle ~= '' and not string.find(string.lower(name), nameNeedle, 1, true) and not string.find(string.lower(id), nameNeedle, 1, true) then
      ok = false
    end
    if ok and dataNeedle ~= '' then
      local data = redis.call('HGET', key, 'data')
      ok = data and string.find(data, dataNeedle, 1, true) ~= nil
    end
  end
  if ok then out[#out + 1] = id end
end
return out
`

/**
 * Completed and failed counts from BullMQ's per-minute metrics, ending at ARGV[1] (ms).
 * KEYS: metrics:completed, metrics:completed:data, metrics:failed, metrics:failed:data.
 * ARGV[2] '1' also returns the 30 per-minute values, oldest first; ARGV[3] '1' also returns
 * 24-hour totals.
 *
 * BullMQ only appends to the data list when a job finishes, so the head of the list is the
 * minute before prevTS, not the current minute; the current minute is count - prevCount.
 * Returns {enabled, completed30, failed30, completedSeries, failedSeries, completed24h, failed24h}.
 */
export const QUEUE_METRICS = `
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
  local need = math.min(prevMin - 1 - oldest, minutes)
  local data = {}
  if need >= 0 then data = redis.call('LRANGE', dataKey, 0, need) end
  for m = oldest, nowMin do
    local v = 0
    if m == prevMin then
      v = tonumber(meta[1] or 0) - tonumber(meta[3] or 0)
    elseif m < prevMin then
      v = tonumber(data[prevMin - m] or 0)
    end
    sum = sum + v
    if series then series[#series + 1] = v end
  end
  return sum
end

local out = {}
for k = 1, 3, 2 do
  local meta = redis.call('HMGET', KEYS[k], 'count', 'prevTS', 'prevCount')
  if meta[2] then enabled = 1 end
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
return {enabled, out[1][1], out[2][1], out[1][2], out[2][2], out[1][3], out[2][3], out[1][4], out[2][4]}
`

/**
 * Sorts and filters the jobs of one or more states inside Redis and returns one page.
 * KEYS[1] queue key prefix. ARGV: field, dir, start, count, cap, name needle (lowercase),
 * data needle, then (state, key suffix, 'l' for list or 'z' for sorted set) triples.
 * Fields: id, name, state, timestamp, finishedOn, duration, atm, priority. Jobs without a value
 * (unfinished jobs for finishedOn and duration) sort last in both directions.
 * Returns {-1, total} when the states hold more than cap jobs, else {matched, id, state, ...}.
 */
export const SORT_JOBS = `
local base = KEYS[1]
local field, desc = ARGV[1], ARGV[2] == 'desc'
local start, count, cap = tonumber(ARGV[3]), tonumber(ARGV[4]), tonumber(ARGV[5])
local nameNeedle, dataNeedle = ARGV[6], ARGV[7]
local total = 0
for i = 8, #ARGV, 3 do
  local key = base .. ARGV[i + 1]
  if ARGV[i + 2] == 'l' then total = total + redis.call('LLEN', key) else total = total + redis.call('ZCARD', key) end
end
if total > cap then return {-1, total} end

local rows = {}
for i = 8, #ARGV, 3 do
  local state, key = ARGV[i], base .. ARGV[i + 1]
  local ids
  if ARGV[i + 2] == 'l' then ids = redis.call('LRANGE', key, 0, -1) else ids = redis.call('ZRANGE', key, 0, -1) end
  for _, id in ipairs(ids) do
    if string.sub(id, 1, 2) ~= '0:' then
      local jk = base .. id
      local keep = true
      if nameNeedle ~= '' then
        local name = redis.call('HGET', jk, 'name') or ''
        keep = string.find(string.lower(name), nameNeedle, 1, true) ~= nil or string.find(string.lower(id), nameNeedle, 1, true) ~= nil
      end
      if keep and dataNeedle ~= '' then
        local data = redis.call('HGET', jk, 'data')
        keep = data ~= false and data ~= nil and string.find(data, dataNeedle, 1, true) ~= nil
      end
      if keep then
        local v
        if field == 'id' then v = tonumber(id) or id
        elseif field == 'state' then v = state
        elseif field == 'name' then v = string.lower(redis.call('HGET', jk, 'name') or '')
        elseif field == 'duration' then
          local f = redis.call('HMGET', jk, 'processedOn', 'finishedOn')
          if f[1] and f[2] then v = tonumber(f[2]) - tonumber(f[1]) end
        else
          v = tonumber(redis.call('HGET', jk, field) or '')
          if v == nil and (field == 'atm' or field == 'priority') then v = 0 end
        end
        rows[#rows + 1] = {v, id, state}
      end
    end
  end
end

table.sort(rows, function(a, b)
  local x, y = a[1], b[1]
  if x == nil or y == nil then
    if x == nil and y == nil then return a[2] < b[2] end
    return y == nil
  end
  if x ~= y then
    local tx, ty = type(x), type(y)
    if tx ~= ty then return tx == 'number' end
    if desc then return x > y end
    return x < y
  end
  return a[2] < b[2]
end)

local out = {#rows}
for i = start + 1, math.min(#rows, start + count) do
  out[#out + 1] = rows[i][2]
  out[#out + 1] = rows[i][3]
end
return out
`

/**
 * Groups the newest ARGV[1] failed jobs by error signature inside Redis.
 * KEYS[1] failed zset, KEYS[2] queue key prefix.
 * Returns flat triples: signature, count, newest job id.
 */
export const ERROR_GROUPS = `
local ids
if ARGV[2] and ARGV[2] ~= '' then
  -- Only jobs that failed since ARGV[2] (ms); the failed set is scored by finish time.
  ids = redis.call('ZREVRANGEBYSCORE', KEYS[1], '+inf', ARGV[2], 'LIMIT', 0, tonumber(ARGV[1]))
else
  ids = redis.call('ZREVRANGE', KEYS[1], 0, tonumber(ARGV[1]) - 1)
end
local counts = {}
local latest = {}
local order = {}
for _, id in ipairs(ids) do
  local reason = redis.call('HGET', KEYS[2] .. id, 'failedReason') or ''
  local line = string.match(reason, '[^\\n]*') or ''
  line = string.sub(line, 1, 300)
  line = string.gsub(line, '[%w%._%%+%-]+@[%w%.%-]+%.%a+', '<email>')
  line = string.gsub(line, '%x%x%x%x%x%x%x%x%-%x%x%x%x%-%x%x%x%x%-%x%x%x%x%-%x%x%x%x%x%x%x%x%x%x%x%x', '<uuid>')
  line = string.gsub(line, '%d%d%d%d+', '<n>')
  line = string.sub(line, 1, 160)
  if line == '' then line = '(no reason)' end
  if not counts[line] then
    counts[line] = 0
    latest[line] = id
    order[#order + 1] = line
  end
  counts[line] = counts[line] + 1
end
local out = {#ids}
for _, line in ipairs(order) do
  out[#out + 1] = line
  out[#out + 1] = counts[line]
  out[#out + 1] = latest[line]
end
return out
`
