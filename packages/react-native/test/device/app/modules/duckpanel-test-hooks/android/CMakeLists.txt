cmake_minimum_required(VERSION 3.22.1)
project(duckpanel_test_hooks C)

add_library(duckpanel_test_hooks SHARED src/main/cpp/hooks.c)
target_compile_options(duckpanel_test_hooks PRIVATE -O1 -fno-omit-frame-pointer)
target_link_options(duckpanel_test_hooks PRIVATE -Wl,--build-id=sha1 -Wl,-z,max-page-size=16384)
target_link_libraries(duckpanel_test_hooks log)
