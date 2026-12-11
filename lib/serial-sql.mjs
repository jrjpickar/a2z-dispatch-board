// Queue application queries before giving them to postgres.js. max_pipeline: 0
// skips the driver's transaction reservation callback in 3.x; max_pipeline: 1
// alone still permits overlapping queries. Keep native transactions and prevent
// overlap here instead. Transaction callbacks get their own queue so the outer
// queue stays held until COMMIT/ROLLBACK without blocking the callback's queries.
export function serialSql(sql) {
  let pending = Promise.resolve();
  const enqueue = run => {
    const result = pending.then(run);
    pending = result.catch(() => {});
    return result;
  };
  return new Proxy(sql, {
    apply(target, thisArg, args) {
      // Tagged SQL executes; sql.json(), sql(identifier), and other helpers don't.
      if (Array.isArray(args[0]) && Object.hasOwn(args[0], 'raw')) {
        return enqueue(() => Reflect.apply(target, thisArg, args));
      }
      return Reflect.apply(target, thisArg, args);
    },
    get(target, key) {
      if (key === 'unsafe' || key === 'end') {
        return (...args) => enqueue(() => target[key](...args));
      }
      if ((key === 'begin' || key === 'savepoint') && typeof target[key] === 'function') {
        return (...args) => enqueue(() => {
          const callback = args.pop();
          return target[key](...args, tx => callback(serialSql(tx)));
        });
      }
      return Reflect.get(target, key);
    }
  });
}
