function normalizeConcurrencyLimit(value, defaultLimit = 1) {
  const numericDefault = Number(defaultLimit);
  const fallback =
    Number.isFinite(numericDefault) && numericDefault >= 1
      ? Math.floor(numericDefault)
      : 1;
  const numericValue = Number(value);
  if (!Number.isFinite(numericValue) || numericValue <= 0) {
    return fallback;
  }
  return Math.max(1, Math.floor(numericValue));
}

async function mapWithConcurrency(items, concurrency, worker, options = {}) {
  const results = Array.from({ length: items.length });
  if (items.length === 0) return results;
  const { abortOnError = false } = options || {};
  const limit = normalizeConcurrencyLimit(concurrency, 1);
  const workerCount = Math.min(limit, items.length);
  let nextIndex = 0;
  let aborted = false;
  let firstError = null;
  const runners = Array.from({ length: workerCount }, async () => {
    while (!aborted) {
      const idx = nextIndex;
      if (idx >= items.length) break;
      nextIndex = idx + 1;
      if (abortOnError) {
        try {
          results[idx] = await worker(items[idx], idx);
        } catch (err) {
          if (!aborted) {
            aborted = true;
            firstError = err;
          }
          break;
        }
      } else {
        results[idx] = await worker(items[idx], idx);
      }
    }
  });
  await Promise.all(runners);
  if (aborted) {
    throw firstError;
  }
  return results;
}

function createConcurrencyLimiter(maxConcurrency, options = {}) {
  const { defaultLimit = 1 } = options || {};
  const limit = normalizeConcurrencyLimit(maxConcurrency, defaultLimit);
  let active = 0;
  let queueHead = 0;
  const queue = [];

  function next() {
    while (active < limit && queueHead < queue.length) {
      active += 1;
      const { fn, resolve, reject } = queue[queueHead];
      queue[queueHead] = undefined;
      queueHead += 1;
      if (queueHead > 64 && queueHead * 2 >= queue.length) {
        queue.splice(0, queueHead);
        queueHead = 0;
      }
      Promise.resolve()
        .then(fn)
        .then(
          (value) => {
            active -= 1;
            next();
            resolve(value);
          },
          (err) => {
            active -= 1;
            next();
            reject(err);
          },
        );
    }
  }

  return function runLimited(fn) {
    return new Promise((resolve, reject) => {
      queue.push({ fn, resolve, reject });
      next();
    });
  };
}

module.exports = {
  mapWithConcurrency,
  createConcurrencyLimiter,
};
