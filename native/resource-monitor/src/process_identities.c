// Read all four identity fields from the same Darwin kernel snapshot, plus
// macOS physical footprint, verified kill, and event-driven memory-pressure watch.
#include <dispatch/dispatch.h>
#include <errno.h>
#include <libproc.h>
#include <signal.h>
#include <stdint.h>
#include <stdlib.h>
#include <sys/resource.h>
#include <sys/sysctl.h>

// Includes compressed memory and excludes clean shared pages, unlike resident size.
uint64_t t3_physical_footprint(int pid) {
    struct rusage_info_v2 usage;
    if (proc_pid_rusage(pid, RUSAGE_INFO_V2, (rusage_info_t *)&usage) != 0) return 0;
    return usage.ri_phys_footprint;
}

typedef void (*identity_visitor)(void *, int, int, int, int64_t, const char *);
typedef void (*memory_pressure_callback)(void *, uint32_t);

int t3_process_identities(void *context, identity_visitor visit) {
    int mib[] = {CTL_KERN, KERN_PROC, KERN_PROC_ALL};
    for (int attempt = 0; attempt < 3; attempt++) {
        size_t len = 0;
        if (sysctl(mib, 3, NULL, &len, NULL, 0) != 0) return -1;
        len += 32 * sizeof(struct kinfo_proc); // Allow for forks between the two calls.
        struct kinfo_proc *rows = malloc(len);
        if (!rows) return -1;
        if (sysctl(mib, 3, rows, &len, NULL, 0) == 0) {
            for (size_t i = 0; i < len / sizeof(*rows); i++) {
                struct kinfo_proc *row = &rows[i];
                if (row->kp_proc.p_pid <= 0) continue;
                row->kp_proc.p_comm[sizeof(row->kp_proc.p_comm) - 1] = '\0';
                const struct timeval start = row->kp_proc.p_starttime;
                visit(context, row->kp_proc.p_pid, row->kp_eproc.e_ppid, row->kp_eproc.e_pgid,
                      (int64_t)start.tv_sec * 1000000 + start.tv_usec, row->kp_proc.p_comm);
            }
            free(rows);
            return 0;
        }
        int error = errno;
        free(rows);
        if (error != ENOMEM) break;
    }
    return -1;
}

int t3_process_footprint(int pid, uint64_t *footprint_out) {
    if (pid <= 0 || !footprint_out) return -1;
    struct rusage_info_v4 info;
    if (proc_pid_rusage(pid, RUSAGE_INFO_V4, (rusage_info_t *)&info) != 0) {
        return -1;
    }
    *footprint_out = info.ri_phys_footprint;
    return 0;
}

int t3_swap_usage_bytes(uint64_t *swap_used_out, uint64_t *total_mem_out) {
    if (!swap_used_out || !total_mem_out) return -1;
    struct xsw_usage swap_usage;
    size_t swap_len = sizeof(swap_usage);
    if (sysctlbyname("vm.swapusage", &swap_usage, &swap_len, NULL, 0) != 0) {
        return -1;
    }
    uint64_t memsize = 0;
    size_t mem_len = sizeof(memsize);
    if (sysctlbyname("hw.memsize", &memsize, &mem_len, NULL, 0) != 0 || memsize == 0) {
        return -1;
    }
    *swap_used_out = swap_usage.xsu_used;
    *total_mem_out = memsize;
    return 0;
}

int t3_kill_verified_process(int pid, int64_t expected_start_micros) {
    if (pid <= 1) return -1;
    int mib[] = {CTL_KERN, KERN_PROC, KERN_PROC_PID, pid};
    struct kinfo_proc row;
    size_t len = sizeof(row);
    if (sysctl(mib, 4, &row, &len, NULL, 0) != 0 || len != sizeof(row)) {
        return -1;
    }
    if (row.kp_proc.p_pid != pid) return -1;
    const struct timeval start = row.kp_proc.p_starttime;
    int64_t actual_start = (int64_t)start.tv_sec * 1000000 + start.tv_usec;
    if (actual_start != expected_start_micros) return -1;
    return kill(pid, SIGKILL);
}

struct t3_pressure_watcher {
    dispatch_source_t source;
    void *context;
    memory_pressure_callback callback;
    void (*drop_context)(void *);
};

static void t3_pressure_event_handler(void *raw) {
    struct t3_pressure_watcher *watcher = (struct t3_pressure_watcher *)raw;
    unsigned long flags = dispatch_source_get_data(watcher->source);
    uint32_t level = (flags & DISPATCH_MEMORYPRESSURE_CRITICAL) ? 4
                   : (flags & DISPATCH_MEMORYPRESSURE_WARN) ? 2
                   : 1;
    watcher->callback(watcher->context, level);
}

static void t3_pressure_cancel_handler(void *raw) {
    struct t3_pressure_watcher *watcher = (struct t3_pressure_watcher *)raw;
    if (watcher->drop_context) {
        watcher->drop_context(watcher->context);
    }
    dispatch_release(watcher->source);
    free(watcher);
}

void *t3_watch_memory_pressure(
    void *context,
    memory_pressure_callback callback,
    void (*drop_context)(void *)
) {
    dispatch_queue_t queue = dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0);
    if (!queue) {
        if (drop_context) drop_context(context);
        return NULL;
    }
    struct t3_pressure_watcher *watcher = malloc(sizeof(*watcher));
    if (!watcher) {
        if (drop_context) drop_context(context);
        return NULL;
    }
    dispatch_source_t source = dispatch_source_create(
        DISPATCH_SOURCE_TYPE_MEMORYPRESSURE,
        0,
        DISPATCH_MEMORYPRESSURE_WARN | DISPATCH_MEMORYPRESSURE_CRITICAL,
        queue
    );
    if (!source) {
        free(watcher);
        if (drop_context) drop_context(context);
        return NULL;
    }
    watcher->source = source;
    watcher->context = context;
    watcher->callback = callback;
    watcher->drop_context = drop_context;
    dispatch_set_context(source, watcher);
    dispatch_source_set_event_handler_f(source, t3_pressure_event_handler);
    dispatch_source_set_cancel_handler_f(source, t3_pressure_cancel_handler);
    dispatch_resume(source);
    return watcher;
}

void t3_unwatch_memory_pressure(void *raw) {
    if (!raw) return;
    struct t3_pressure_watcher *watcher = (struct t3_pressure_watcher *)raw;
    dispatch_source_cancel(watcher->source);
}
