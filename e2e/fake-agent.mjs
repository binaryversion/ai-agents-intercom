// A stand-in coding agent for the e2e run: it reports its status to hc (OSC 7501) like a real harness.
// Starts idle; whatever is typed starts a "turn" (working), which ends (done) once input goes quiet.
// The terminal echoes what is typed, so `hc read` shows it.
// It reports itself as claude-code: hc then lists the terminal's agent as `claude-code`, matching the harness it
// registers with (the waker reports an agent gone once hc shows another program in its terminal).
const report = (state) => process.stdout.write(`\x1b]7501;state=${state}:app=claude-code\x07`);
report('idle');
let quiet;
process.stdin.setEncoding('utf8');
process.stdin.on('data', () => {
  report('working');
  clearTimeout(quiet);
  quiet = setTimeout(() => report('done'), 500);
});
