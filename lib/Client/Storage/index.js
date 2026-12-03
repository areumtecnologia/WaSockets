"use strict"

Object.defineProperty(exports, "__esModule", { value: true })

const { BaseStorageAdapter } = require("./BaseStorageAdapter")
const { MemoryStorageAdapter } = require("./MemoryStorageAdapter")
const { FileStorageAdapter } = require("./FileStorageAdapter")
const { HybridStorageAdapter } = require("./HybridStorageAdapter")

exports.BaseStorageAdapter = BaseStorageAdapter
exports.MemoryStorageAdapter = MemoryStorageAdapter
exports.FileStorageAdapter = FileStorageAdapter
exports.HybridStorageAdapter = HybridStorageAdapter
