import {work} from './core.mjs'
const id=process.argv[2]
if(/^[a-f0-9]{64}$/.test(id))await work(id)
