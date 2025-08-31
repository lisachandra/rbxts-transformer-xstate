#!/bin/sh

source ~/.bashrc
npm install -g corepack
corepack enable
corepack install
pnpm install
