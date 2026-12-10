#!/usr/bin/env node
import { runMetisCli } from './cli.js'

runMetisCli(process.argv.slice(2))
  .then((code) => {
    if (code !== 0) process.exitCode = code
  })
  .catch((error: unknown) => {
    console.error('[metis] fatal:', error)
    process.exit(1)
  })
