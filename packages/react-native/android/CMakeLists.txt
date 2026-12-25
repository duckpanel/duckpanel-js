cmake_minimum_required(VERSION 3.22.1)
project(duckpanel_rn C)

add_library(duckpanel_rn SHARED src/main/cpp/crash.c)
set_target_properties(duckpanel_rn PROPERTIES C_STANDARD 11)
target_compile_options(duckpanel_rn PRIVATE -O2 -fno-omit-frame-pointer -Wall -fvisibility=hidden)
target_link_options(duckpanel_rn PRIVATE -Wl,--build-id=sha1 -Wl,-z,max-page-size=16384)
