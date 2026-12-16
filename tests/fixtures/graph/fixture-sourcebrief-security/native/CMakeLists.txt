cmake_minimum_required(VERSION 3.16)
project(fixture_sourcebrief_native C)
add_library(fixture_core src/core.c)
target_include_directories(fixture_core PUBLIC include)
