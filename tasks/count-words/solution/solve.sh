#!/bin/sh
set -eu
wc -w < notes.txt | tr -d ' ' > count.txt
