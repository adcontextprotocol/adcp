// Moves this process's clock: `new Date()` and `Date.now()` start at the given
// instant and advance from there, so elapsed time still behaves normally.
// Tests call startClockAt(); a subprocess loads this file with --require and
// TEST_CLOCK_NOW set (see fixedClockEnv).
'use strict';

function startClockAt(iso) {
  const RealDate = Date;
  const realNow = RealDate.now.bind(RealDate);
  const offset = RealDate.parse(iso) - realNow();
  if (Number.isNaN(offset)) throw new Error(`Not an ISO 8601 instant: ${iso}`);
  const now = () => realNow() + offset;

  const ShiftedDate = new Proxy(RealDate, {
    construct: (target, args, newTarget) => Reflect.construct(target, args.length ? args : [now()], newTarget),
    apply: () => new RealDate(now()).toString(),
  });
  RealDate.now = now;
  RealDate.prototype.constructor = ShiftedDate;
  globalThis.Date = ShiftedDate;
}

module.exports = { startClockAt };

if (process.env.TEST_CLOCK_NOW) startClockAt(process.env.TEST_CLOCK_NOW);
