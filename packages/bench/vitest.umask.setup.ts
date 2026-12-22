// The official-results readers refuse a group- or world-writable artifact (official-results.ts), and the tests
// write their fixtures with the process umask. CI runs under umask 022; Ubuntu's default user umask is 0002, which
// made those fixtures group-writable and failed the bench suite on a contributor's machine. Mask the
// group and other write bits for this test process and the children it starts, keeping any stricter umask.
const previous = process.umask(0o022);
process.umask(previous | 0o022);
