// Loaded via --import before the app: jemalloc is already mapped into this
// process, so drop the preload variables so spawned runtimes/user commands
// do not inherit them.
delete process.env.LD_PRELOAD;
delete process.env.MALLOC_CONF;
