// GM_xmlhttpRequest must never buffer an unbounded response in the main
// process. Run with: npm test
const { readCapped, ResponseTooLarge } = require('../lib/read-capped.js');

let fail = 0;
const check = (name, cond) => { console.log((cond ? 'ok   ' : 'FAIL ') + name); if (!cond) fail++; };

const makeStream = (parts) => {
  const queue = parts.slice();
  const state = { cancelled: false };
  return {
    state,
    getReader: () => ({
      read: async () => (queue.length
        ? { done: false, value: Buffer.from(queue.shift()) }
        : { done: true }),
      cancel: async () => { state.cancelled = true; }
    })
  };
};

(async () => {
  const small = makeStream(['ab', 'cd']);
  const buf = await readCapped(small, 10);
  check('joins a response under the cap', buf.toString() === 'abcd');
  check('does not cancel a complete stream', !small.state.cancelled);

  // exactly at the cap is allowed
  const exact = makeStream(['abcd', 'efgh']);
  const atCap = await readCapped(exact, 8);
  check('accepts a response exactly at the cap', atCap.length === 8);

  // one byte over: stop and cancel instead of buffering the rest
  const big = makeStream(['abcd', 'efgh', 'ijkl']);
  let err = null;
  try { await readCapped(big, 8); } catch (e) { err = e; }
  check('rejects a streamed response over the cap', err instanceof ResponseTooLarge);
  check('reports the running total', err && err.bytes === 12);
  check('cancels the stream when the cap is hit', big.state.cancelled);

  // no body (204 / HEAD) is empty, not a crash
  check('treats a missing body as empty', (await readCapped(null, 8)).length === 0);

  // a non-stream body still gets the cap check
  const plain = { arrayBuffer: async () => Buffer.from('0123456789') };
  let plainErr = null;
  try { await readCapped(plain, 4); } catch (e) { plainErr = e; }
  check('caps a non-stream body too', plainErr instanceof ResponseTooLarge);

  if (fail) {
    console.log('\n' + fail + ' check(s) failed');
    process.exit(1);
  }
  console.log('\nall checks passed');
})();
