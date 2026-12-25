#include "ExceptionHook.h"
#include <CoreFoundation/CoreFoundation.h>
#include <dlfcn.h>
#include <mach-o/dyld.h>
#include <mach-o/loader.h>
#include <pthread.h>
#include <stdatomic.h>
#include <string.h>
#include <stdlib.h>

#if !TARGET_OS_WATCH

enum { capacity = 2048 };
static DPImage images[capacity];
static atomic_bool dead[capacity];
static atomic_int count;
static char bundle[PATH_MAX];
static size_t bundleLength;

_Static_assert(ATOMIC_INT_LOCK_FREE == 2 && ATOMIC_BOOL_LOCK_FREE == 2, "Signal-safe reads required");

int DPImageCount(void) {
    return atomic_load_explicit(&count, memory_order_acquire);
}

const DPImage *DPImageAt(int index) {
    if (index < 0 || index >= DPImageCount() || atomic_load(&dead[index])) return NULL;
    return &images[index];
}

int DPImageFind(uintptr_t addr) {
    int limit = DPImageCount();
    for (int i = 0; i < limit; i++) {
        if (images[i].base <= addr && addr < images[i].textEnd && !atomic_load(&dead[i])) return i;
    }
    return -1;
}

static void removeImage(const struct mach_header *header, intptr_t slide) {
    int index = DPImageFind((uintptr_t)header);
    if (index >= 0) atomic_store(&dead[index], true);
}

static void addImage(const struct mach_header *header, intptr_t slide) {
    Dl_info info;
    if (header->magic != MH_MAGIC_64 || !dladdr(header, &info) || !info.dli_fname) return;
    // dyld serializes callbacks. Readers never consult dyld or reuse an unloaded slot.
    int index = DPImageCount();
    if (index == capacity) return;
    DPImage *image = &images[index];
    image->base = (uintptr_t)header;
    image->arch = header->cputype == CPU_TYPE_X86_64 ? "x86_64" :
        (header->cpusubtype & ~CPU_SUBTYPE_MASK) == CPU_SUBTYPE_ARM64E ? "arm64e" : "arm64";
    const char *path = info.dli_fname;
    char resolved[PATH_MAX];
    if (realpath(path, resolved)) path = resolved;
    image->inApp = header->filetype == MH_EXECUTE ||
        (bundleLength && !strncmp(path, bundle, bundleLength) && path[bundleLength] == '/');
    const char *slash = strrchr(path, '/');
    strlcpy(image->name, slash ? slash + 1 : path, sizeof(image->name));

    const struct load_command *cmd = (const void *)((const struct mach_header_64 *)header + 1);
    for (uint32_t i = 0; i < header->ncmds; i++) {
        if (cmd->cmd == LC_UUID) {
            memcpy(image->uuid, ((const struct uuid_command *)cmd)->uuid, sizeof(image->uuid));
        } else if (cmd->cmd == LC_SEGMENT_64) {
            const struct segment_command_64 *segment = (const void *)cmd;
            if (!strncmp(segment->segname, SEG_TEXT, sizeof(segment->segname)))
                image->textEnd = image->base + segment->vmsize;
        }
        cmd = (const void *)((const char *)cmd + cmd->cmdsize);
    }
    atomic_fetch_add_explicit(&count, 1, memory_order_release);
}

static void start(void) {
    CFURLRef url = CFBundleCopyBundleURL(CFBundleGetMainBundle());
    if (url) {
        char path[PATH_MAX];
        if (CFURLGetFileSystemRepresentation(url, true, (UInt8 *)path, sizeof(path)) &&
            realpath(path, bundle))
            bundleLength = strlen(bundle);
        CFRelease(url);
    }
    _dyld_register_func_for_remove_image(removeImage);
    _dyld_register_func_for_add_image(addImage);
}

void DPImagesStart(void) {
    static pthread_once_t once = PTHREAD_ONCE_INIT;
    pthread_once(&once, start);
}

#else
void DPImagesStart(void) {}
int DPImageCount(void) { return 0; }
const DPImage *DPImageAt(int index) { return NULL; }
int DPImageFind(uintptr_t addr) { return -1; }
#endif
