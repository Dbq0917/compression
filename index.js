/*!
 * compression
 * Copyright(c) 2010 Sencha Inc.
 * Copyright(c) 2011 TJ Holowaychuk
 * Copyright(c) 2014 Jonathan Ong
 * Copyright(c) 2014-2015 Douglas Christopher Wilson
 * MIT Licensed
 */

'use strict'

/**
 * Module dependencies.
 * @private
 */

var Negotiator = require('negotiator')
var Buffer = require('safe-buffer').Buffer
var bytes = require('bytes')
var compressible = require('compressible')
var debug = require('debug')('compression')
var destroy = require('destroy')
var http = require('http')
var onHeaders = require('on-headers')
var vary = require('vary')
var zlib = require('zlib')

var ResponseCache = require('./lib/cache')
var admission = require('./lib/admission')

/**
 * Module exports.
 */

module.exports = compression
module.exports.filter = shouldCompress
module.exports.ResponseCache = ResponseCache

/**
 * @const
 * whether current node version has brotli support
 */
var hasBrotliSupport = 'createBrotliCompress' in zlib

/**
 * Module variables.
 * @private
 */
var cacheControlNoTransformRegExp = /(?:^|,)\s*?no-transform\s*?(?:,|$)/i
var SUPPORTED_ENCODING = hasBrotliSupport ? ['br', 'gzip', 'deflate', 'identity'] : ['gzip', 'deflate', 'identity']
var PREFERRED_ENCODING = hasBrotliSupport ? ['br', 'gzip'] : ['gzip']

var encodingSupported = ['gzip', 'deflate', 'identity', 'br']

/**
 * Default maximum total size of the compressed response cache, in bytes.
 * @private
 */
var DEFAULT_CACHE_MAX_BYTES = 128 * 1024 * 1024

/**
 * Compress response data with gzip / deflate.
 *
 * @param {Object} [options]
 * @return {Function} middleware
 * @public
 */

function compression (options) {
  var opts = options || {}
  var optsBrotli = {}

  // shared cache ledger for every response traversing this middleware
  var cacheMaxBytes = bytes.parse(opts.cacheMaxBytes)
  if (cacheMaxBytes == null) {
    cacheMaxBytes = DEFAULT_CACHE_MAX_BYTES
  }
  var cache = opts.cache || new ResponseCache(cacheMaxBytes)

  if (hasBrotliSupport) {
    Object.assign(optsBrotli, opts.brotli)

    var brotliParams = {}
    brotliParams[zlib.constants.BROTLI_PARAM_QUALITY] = 4

    // set the default level to a reasonable value with balanced speed/ratio
    optsBrotli.params = Object.assign(brotliParams, optsBrotli.params)
  }

  // options
  var filter = opts.filter || shouldCompress
  var threshold = bytes.parse(opts.threshold)
  var enforceEncoding = opts.enforceEncoding || 'identity'

  if (threshold == null) {
    threshold = 1024
  }

  return function compression (req, res, next) {
    var ended = false
    var length
    var listeners = []
    var stream
    var closed = false
    var key
    var cachedChunks
    var servedFromCache = false
    var queuedWrites = []
    var queuedEnd = false
    var queuedEndChunk
    var queuedEndEncoding
    var mode = 'pending' // pending | passthrough | compress | buffered | hit

    var _end = res.end
    var _on = res.on
    var _write = res.write
    var _writeHead = http.ServerResponse.prototype.writeHead

    function flushHead () {
      if (!headersSent(res)) {
        _writeHead.call(res, res.statusCode, res.getHeaders())
      }
    }

    // flush
    res.flush = function flush () {
      if (stream) {
        stream.flush()
      }
    }

    function flushQueued () {
      for (var i = 0; i < queuedWrites.length; i++) {
        stream.write(toBuffer(queuedWrites[i][0], queuedWrites[i][1]))
      }
      queuedWrites = []

      if (queuedEnd) {
        ended = true
        if (queuedEndChunk) {
          stream.end(toBuffer(queuedEndChunk, queuedEndEncoding))
        } else {
          stream.end()
        }
      }
    }

    function negotiateMethod () {
      var negotiator = new Negotiator(req)
      var negotiated = negotiator.encoding(SUPPORTED_ENCODING, PREFERRED_ENCODING)
      if (!req.headers['accept-encoding'] &&
        encodingSupported.indexOf(enforceEncoding) !== -1) {
        negotiated = enforceEncoding
      }
      return negotiated
    }

    // proxy

    res.write = function write (chunk, encoding) {
      if (ended) {
        return false
      }

      if (servedFromCache) {
        return true
      }

      if (mode === 'pending' && !headersSent(res)) {
        prepareHead.call(this)
      }

      if (servedFromCache) {
        return true
      }

      if (mode === 'buffered') {
        queuedWrites.push([chunk, encoding])
        return true
      }

      return stream
        ? stream.write(toBuffer(chunk, encoding))
        : _write.call(this, chunk, encoding)
    }

    res.end = function end (chunk, encoding) {
      if (ended) {
        return false
      }

      if (servedFromCache) {
        return false
      }

      if (mode === 'pending' && !headersSent(res)) {
        if (!this.getHeader('Content-Length')) {
          length = chunkLength(chunk, encoding)
        }
        prepareHead.call(this)
      }

      if (servedFromCache) {
        return false
      }

      if (mode === 'buffered') {
        queuedEnd = true
        queuedEndChunk = chunk
        queuedEndEncoding = encoding
        return res
      }

      if (!stream) {
        return _end.call(this, chunk, encoding)
      }

      // mark ended
      ended = true

      // write Buffer for Node.js 0.8
      return chunk
        ? stream.end(toBuffer(chunk, encoding))
        : stream.end()
    }

    // Runs the header decision logic. For a cacheable representation the
    // raw response head is held until compression finishes; otherwise the
    // real writeHead flushes immediately and on-headers runs the same logic.
    function prepareHead () {
      var method = negotiateMethod()
      var prospectiveKey = method && method !== 'identity'
        ? admission.cacheKey(req, res, method)
        : null

      if (prospectiveKey === null) {
        this.writeHead(this.statusCode)
        return
      }

      onResponseHeaders(method, prospectiveKey)
    }

    res.on = function on (type, listener) {
      if (!listeners || type !== 'drain') {
        return _on.call(this, type, listener)
      }

      if (stream) {
        return stream.on(type, listener)
      }

      // buffer listeners for future stream
      listeners.push([type, listener])

      return this
    }

    function nocompress (msg) {
      debug('no compression: %s', msg)
      mode = 'passthrough'
      addListeners(res, _on, listeners)
      listeners = null

      // replay any application payload captured while the decision was
      // pending, straight through the raw response
      for (var i = 0; i < queuedWrites.length; i++) {
        _write.call(res, toBuffer(queuedWrites[i][0], queuedWrites[i][1]))
      }
      queuedWrites = []

      if (queuedEnd) {
        ended = true
        if (queuedEndChunk) {
          _end.call(res, queuedEndChunk, queuedEndEncoding)
        } else {
          _end.call(res)
        }
      }
    }

    // Release the compression stream when the response closes, freeing native
    // zlib resources even if the client disconnected before it finished.
    _on.call(res, 'close', function onResponseClose () {
      closed = true
      destroy(stream)
    })

    // Header decision logic. Invoked either via the on-headers hook for
    // non-cacheable responses, or directly from prepareHead for cacheable
    // ones so the raw head can stay unflushed while buffering.
    function onResponseHeaders (method, prospectiveKey) {
      // determine if request is filtered
      if (!filter(req, res)) {
        nocompress('filtered')
        return
      }

      // determine if the entity should be transformed
      if (!shouldTransform(req, res)) {
        nocompress('no transform')
        return
      }

      // vary
      vary(res, 'Accept-Encoding')

      // negotiation failed
      if (!method || method === 'identity') {
        nocompress('not acceptable')
        return
      }

      // cache lookup
      key = prospectiveKey || admission.cacheKey(req, res, method)
      if (key !== null) {
        var entry = cache.get(key)
        if (entry !== null) {
          debug('cache hit: %s', key)
          mode = 'hit'
          addListeners(res, _on, listeners)
          listeners = null
          res.setHeader('Content-Encoding', method)
          for (var headerName in entry.headers) {
            if (res.getHeader(headerName) == null) {
              res.setHeader(headerName, entry.headers[headerName])
            }
          }
          res.setHeader('Content-Length', String(entry.body.length))
          servedFromCache = true
          ended = true
          flushHead()
          _write.call(res, entry.body)
          _end.call(res)
          return
        }
      }

      // content-length below threshold
      if (Number(res.getHeader('Content-Length')) < threshold || length < threshold) {
        nocompress('size below threshold')
        return
      }

      var encoding = res.getHeader('Content-Encoding') || 'identity'

      // already encoded
      if (encoding !== 'identity') {
        nocompress('already encoded')
        return
      }

      // head
      if (req.method === 'HEAD') {
        nocompress('HEAD request')
        return
      }

      var cacheable = key !== null
      if (cacheable) {
        mode = 'buffered'
        cachedChunks = []
      } else {
        mode = 'compress'
      }

      // compression stream
      debug('%s compression', method)
      stream = method === 'gzip'
        ? zlib.createGzip(opts)
        : method === 'br'
          ? zlib.createBrotliCompress(optsBrotli)
          : zlib.createDeflate(opts)

      if (closed) {
        destroy(stream)
        stream = null
        return
      }

      addListeners(stream, stream.on, listeners)

      res.setHeader('Content-Encoding', method)
      res.removeHeader('Content-Length')

      stream.on('data', function onStreamData (chunk) {
        if (cachedChunks) {
          cachedChunks.push(chunk)
          return
        }

        if (_write.call(res, chunk) === false) {
          stream.pause()
        }
      })

      stream.on('end', function onStreamEnd () {
        if (cachedChunks) {
          var body = Buffer.concat(cachedChunks)
          var cachedHeaders = {
            'Content-Type': res.getHeader('Content-Type')
          }
          var cacheControl = res.getHeader('Cache-Control')
          if (cacheControl) {
            cachedHeaders['Cache-Control'] = cacheControl
          }
          var etag = res.getHeader('ETag')
          if (etag) {
            cachedHeaders.ETag = etag
          }
          var lastModified = res.getHeader('Last-Modified')
          if (lastModified) {
            cachedHeaders['Last-Modified'] = lastModified
          }
          cache.set(key, {
            body: body,
            headers: cachedHeaders
          })

          // restore the raw response before flushing the held head, or the
          // buffered wrappers would swallow the compressed bytes and emit
          // the queued application payload instead
          res.write = _write
          res.end = _end
          res.setHeader('Content-Length', String(body.length))
          flushHead()
          _write.call(res, body)
          _end.call(res)
          cachedChunks = null
          return
        }

        _end.call(res)
      })

      _on.call(res, 'drain', function onResponseDrain () {
        stream.resume()
      })

      if (cacheable) {
        process.nextTick(flushQueued)
      }
    }

    onHeaders(res, function onResponseHeadersHook () {
      if (mode !== 'pending') {
        return
      }
      onResponseHeaders(negotiateMethod(), null)
    })

    next()
  }
}

/**
 * Add bufferred listeners to stream
 * @private
 */

function addListeners (stream, on, listeners) {
  for (var i = 0; i < listeners.length; i++) {
    on.apply(stream, listeners[i])
  }
}

/**
 * Get the length of a given chunk
 */

function chunkLength (chunk, encoding) {
  if (!chunk) {
    return 0
  }

  return Buffer.isBuffer(chunk)
    ? chunk.length
    : Buffer.byteLength(chunk, encoding)
}

/**
 * Default filter function.
 * @private
 */

function shouldCompress (req, res) {
  var type = res.getHeader('Content-Type')

  if (type === undefined || !compressible(type)) {
    debug('%s not compressible', type)
    return false
  }

  return true
}

/**
 * Determine if the entity should be transformed.
 * @private
 */

function shouldTransform (req, res) {
  var cacheControl = res.getHeader('Cache-Control')

  // Don't compress for Cache-Control: no-transform
  // https://tools.ietf.org/html/rfc7234#section-5.2.2.4
  return !cacheControl ||
    !cacheControlNoTransformRegExp.test(cacheControl)
}

/**
 * Coerce arguments to Buffer
 * @private
 */

function toBuffer (chunk, encoding) {
  return Buffer.isBuffer(chunk)
    ? chunk
    : Buffer.from(chunk, encoding)
}

/**
 * Determine if the response headers have been sent.
 *
 * @param {object} res
 * @returns {boolean}
 * @private
 */

function headersSent (res) {
  return typeof res.headersSent !== 'boolean'
    ? Boolean(res._header)
    : res.headersSent
}
