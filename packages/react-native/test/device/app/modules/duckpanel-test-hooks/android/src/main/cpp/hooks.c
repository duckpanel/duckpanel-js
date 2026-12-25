// Fixture-only crashes for the device runner: a real fault and an abort, two calls deep in this
// library, so the stack has caller frames in an app library.
#include <android/set_abort_message.h>
#include <jni.h>
#include <stdlib.h>

__attribute__((noinline)) static void fault(volatile int *target) {
    *target = 1;
}

__attribute__((noinline)) static void segv(void) {
    fault((volatile int *)0);
    __asm__ volatile("");
}

__attribute__((noinline)) static void stop(void) {
    android_set_abort_message("duckpanel test abort");
    abort();
}

JNIEXPORT void JNICALL Java_io_duckpanel_testhooks_Crashes_segv(JNIEnv *env, jclass cls) {
    segv();
    __asm__ volatile("");
}

JNIEXPORT void JNICALL Java_io_duckpanel_testhooks_Crashes_abort(JNIEnv *env, jclass cls) {
    stop();
    __asm__ volatile("");
}
