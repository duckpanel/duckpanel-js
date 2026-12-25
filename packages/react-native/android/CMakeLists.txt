cmake_minimum_required(VERSION 3.22.1)
project(duckpanel_rn C)

add_library(duckpanel_rn SHARED src/main/cpp/duckpanel.c)
target_compile_options(duckpanel_rn PRIVATE -fno-omit-frame-pointer)
target_link_options(duckpanel_rn PRIVATE -Wl,--build-id=sha1 -Wl,-z,max-page-size=16384)
