#!/bin/sh
cd "$(dirname "$0")" && exec python3 eval.py "${1:-dev}"
