export default function (pi: any) {
  pi.on('session_start', () => { throw new Error('fixture-session-start-failure'); });
}
