var after = require('after')
var assert = require('assert')
var Buffer = require('safe-buffer').Buffer
var bytes = require('bytes')
var crypto = require('crypto')
var http = require('http')
var request = require('supertest')
var zlib = require('zlib')

var describeHttp2 = describe.skip
try {
  var http2 = require('http2')
  describeHttp2 = describe
} catch (err) {
  if (err) {
    console.log('http2 tests disabled.')
  }
}

var compression = require('..')

/**
 * @const
 * whether current node version has brotli support
 */
var hasBrotliSupport = 'createBrotliCompress' in zlib
var brotli = hasBrotliSupport ? it : it.skip

describe('compression()', function () {
  it('should skip HEAD', function (done) {
    var server = createServer({ threshold: 0 }, function (req, res) {
      res.setHeader('Content-Type', 'text/plain')
      res.end('hello, world')
    })

    request(server)
      .head('/')
      .set('Accept-Encoding', 'gzip')
      .expect(shouldNotHaveHeader('Content-Encoding'))
      .expect(200, done)
  })

  it('should skip unknown accept-encoding', function (done) {
    var server = createServer({ threshold: 0 }, function (req, res) {
      res.setHeader('Content-Type', 'text/plain')
      res.end('hello, world')
    })

    request(server)
      .get('/')
      .set('Accept-Encoding', 'bogus')
      .expect(shouldNotHaveHeader('Content-Encoding'))
      .expect(200, done)
  })

  it('should skip if content-encoding already set', function (done) {
    var server = createServer({ threshold: 0 }, function (req, res) {
      res.setHeader('Content-Type', 'text/plain')
      res.setHeader('Content-Encoding', 'x-custom')
      res.end('hello, world')
    })

    request(server)
      .get('/')
      .set('Accept-Encoding', 'gzip')
      .expect('Content-Encoding', 'x-custom')
      .expect(200, 'hello, world', done)
  })

  it('should set Vary', function (done) {
    var server = createServer({ threshold: 0 }, function (req, res) {
      res.setHeader('Content-Type', 'text/plain')
      res.end('hello, world')
    })

    request(server)
      .get('/')
      .set('Accept-Encoding', 'gzip')
      .expect('Content-Encoding', 'gzip')
      .expect('Vary', 'Accept-Encoding', done)
  })

  it('should set Vary even if Accept-Encoding is not set', function (done) {
    var server = createServer({ threshold: 1000 }, function (req, res) {
      res.setHeader('Content-Type', 'text/plain')
      res.end('hello, world')
    })

    request(server)
      .get('/')
      .expect('Vary', 'Accept-Encoding')
      .expect(shouldNotHaveHeader('Content-Encoding'))
      .expect(200, done)
  })

  it('should not set Vary if Content-Type does not pass filter', function (done) {
    var server = createServer(null, function (req, res) {
      res.setHeader('Content-Type', 'image/jpeg')
      res.end()
    })

    request(server)
      .get('/')
      .expect(shouldNotHaveHeader('Vary'))
      .expect(200, done)
  })

  it('should set Vary for HEAD request', function (done) {
    var server = createServer({ threshold: 0 }, function (req, res) {
      res.setHeader('Content-Type', 'text/plain')
      res.end('hello, world')
    })

    request(server)
      .head('/')
      .set('Accept-Encoding', 'gzip')
      .expect('Vary', 'Accept-Encoding', done)
  })

  it('should transfer chunked', function (done) {
    var server = createServer({ threshold: 0 }, function (req, res) {
      res.setHeader('Content-Type', 'text/plain')
      res.end('hello, world')
    })

    request(server)
      .get('/')
      .set('Accept-Encoding', 'gzip')
      .expect('Transfer-Encoding', 'chunked', done)
  })

  it('should remove Content-Length for chunked', function (done) {
    var server = createServer({ threshold: 0 }, function (req, res) {
      res.setHeader('Content-Type', 'text/plain')
      res.end('hello, world')
    })

    request(server)
      .get('/')
      .expect('Content-Encoding', 'gzip')
      .expect(shouldNotHaveHeader('Content-Length'))
      .expect(200, done)
  })

  it('should work with encoding arguments', function (done) {
    var server = createServer({ threshold: 0 }, function (req, res) {
      res.setHeader('Content-Type', 'text/plain')
      res.write('hello, ', 'utf8')
      res.end('world', 'utf8')
    })

    request(server)
      .get('/')
      .set('Accept-Encoding', 'gzip')
      .expect('Transfer-Encoding', 'chunked')
      .expect(200, 'hello, world', done)
  })

  it('should allow writing after close', function (done) {
    // UGH
    var server = createServer({ threshold: 0 }, function (req, res) {
      res.setHeader('Content-Type', 'text/plain')
      res.once('close', function () {
        res.write('hello, ')
        res.end('world')
        done()
      })
      res.destroy()
    })

    request(server)
      .get('/')
      .end(function () {})
  })

  // @see https://github.com/expressjs/compression/security/advisories/GHSA-vc2v-76pw-4v95
  it('should destroy the compression stream on response close (gzip)', function (done) {
    assertDestroyedOnClose('createGzip', 'gzip', done)
  })

  // @see https://github.com/expressjs/compression/security/advisories/GHSA-vc2v-76pw-4v95
  it('should destroy the compression stream on response close (deflate)', function (done) {
    assertDestroyedOnClose('createDeflate', 'deflate', done)
  })

  // @see https://github.com/expressjs/compression/security/advisories/GHSA-vc2v-76pw-4v95
  brotli('should destroy the compression stream on response close (brotli)', function (done) {
    assertDestroyedOnClose('createBrotliCompress', 'br', done)
  })

  // @see https://github.com/expressjs/compression/security/advisories/GHSA-vc2v-76pw-4v95
  it('should destroy a compression stream created after the response closed', function (done) {
    var original = zlib.createGzip
    var stream
    var cleaned = false
    // finish once both the server-side assertion has run and the aborted
    // request has errored; supertest closes the server after the latter
    var cb = after(2, done)

    Object.defineProperty(zlib, 'createGzip', {
      configurable: true,
      value: function () {
        stream = original.apply(this, arguments)
        wrapCleanup(stream, function () {
          cleaned = true
        })
        return stream
      }
    })

    var server = createServer({ threshold: 0 }, function (req, res) {
      res.setHeader('Content-Type', 'text/plain')
      res.once('close', function () {
        // start an eligible compressed response after the client already left,
        // so the stream is created after the only close event
        res.write(Buffer.alloc(128 * 1024))
        res.end()
        setImmediate(function () {
          var err = null
          try {
            assert.ok(stream)
            assert.strictEqual(cleaned, true)
          } catch (e) {
            err = e
          }
          Object.defineProperty(zlib, 'createGzip', {
            configurable: true,
            value: original
          })
          cb(err)
        })
      })
      res.destroy()
    })

    request(server)
      .get('/')
      .set('Accept-Encoding', 'gzip')
      .end(function () {
        cb()
      })
  })

  it('should back-pressure when compressed', function (done) {
    var buf
    var cb = after(2, done)
    var client
    var drained = false
    var resp
    var server = createServer({ threshold: 0 }, function (req, res) {
      resp = res

      res.on('drain', function () {
        drained = true
      })

      res.setHeader('Content-Type', 'text/plain')
      res.write('start')
      pressure()
    })

    crypto.randomBytes(1024 * 128, function (err, chunk) {
      if (err) return done(err)
      buf = chunk
      pressure()
    })

    function pressure () {
      if (!buf || !resp || !client) return

      assert.ok(!drained)

      while (resp.write(buf) !== false) {
        resp.flush()
      }

      resp.on('drain', function () {
        assert.ok(resp.write('end'))
        resp.end()
      })

      resp.on('finish', cb)
      client.resume()
    }

    request(server)
      .get('/')
      .request()
      .on('response', function (res) {
        client = res
        assert.strictEqual(res.headers['content-encoding'], 'gzip')
        res.pause()
        res.on('end', function () {
          server.close(cb)
        })
        pressure()
      })
      .end()
  })

  it('should back-pressure when uncompressed', function (done) {
    var buf
    var cb = after(2, done)
    var client
    var drained = false
    var resp
    var server = createServer({ filter: function () { return false } }, function (req, res) {
      resp = res

      res.on('drain', function () {
        drained = true
      })

      res.setHeader('Content-Type', 'text/plain')
      res.write('start')
      pressure()
    })

    crypto.randomBytes(1024 * 128, function (err, chunk) {
      if (err) return done(err)
      buf = chunk
      pressure()
    })

    function pressure () {
      if (!buf || !resp || !client) return

      while (resp.write(buf) !== false) {
        resp.flush()
      }

      resp.on('drain', function () {
        assert.ok(drained)
        assert.ok(resp.write('end'))
        resp.end()
      })
      resp.on('finish', cb)
      client.resume()
    }

    request(server)
      .get('/')
      .request()
      .on('response', function (res) {
        client = res
        shouldNotHaveHeader('Content-Encoding')(res)
        res.pause()
        res.on('end', function () {
          server.close(cb)
        })
        pressure()
      })
      .end()
  })

  it('should transfer large bodies', function (done) {
    var len = bytes('1mb')
    var buf = Buffer.alloc(len, '.')
    var server = createServer({ threshold: 0 }, function (req, res) {
      res.setHeader('Content-Type', 'text/plain')
      res.end(buf)
    })

    request(server)
      .get('/')
      .set('Accept-Encoding', 'gzip')
      .expect('Transfer-Encoding', 'chunked')
      .expect('Content-Encoding', 'gzip')
      .expect(shouldHaveBodyLength(len))
      .expect(200, buf.toString(), done)
  })

  it('should transfer large bodies with multiple writes', function (done) {
    var len = bytes('40kb')
    var buf = Buffer.alloc(len, '.')
    var server = createServer({ threshold: 0 }, function (req, res) {
      res.setHeader('Content-Type', 'text/plain')
      res.write(buf)
      res.write(buf)
      res.write(buf)
      res.end(buf)
    })

    request(server)
      .get('/')
      .set('Accept-Encoding', 'gzip')
      .expect('Transfer-Encoding', 'chunked')
      .expect('Content-Encoding', 'gzip')
      .expect(shouldHaveBodyLength(len * 4))
      .expect(200, done)
  })

  describeHttp2('http2', function () {
    it('should work with http2 server', function (done) {
      var server = createHttp2Server({ threshold: 0 }, function (req, res) {
        res.setHeader(http2.constants.HTTP2_HEADER_CONTENT_TYPE, 'text/plain')
        res.end('hello, world')
      })
      server.on('listening', function () {
        var client = createHttp2Client(server.address().port)
        // using ES5 as Node.js <=4.0.0 does not have Computed Property Names
        var reqHeaders = {}
        reqHeaders[http2.constants.HTTP2_HEADER_ACCEPT_ENCODING] = 'gzip'
        var request = client.request(reqHeaders)
        request.on('response', function (headers) {
          assert.strictEqual(headers[http2.constants.HTTP2_HEADER_STATUS], 200)
          assert.strictEqual(headers[http2.constants.HTTP2_HEADER_CONTENT_TYPE], 'text/plain')
          assert.strictEqual(headers[http2.constants.HTTP2_HEADER_CONTENT_ENCODING], 'gzip')
        })
        var chunks = []
        request.on('data', function (chunk) {
          chunks.push(chunk)
        })
        request.on('end', function () {
          closeHttp2(client, server, function () {
            zlib.gunzip(Buffer.concat(chunks), function (err, data) {
              assert.ok(!err)
              assert.strictEqual(data.toString(), 'hello, world')
              done()
            })
          })
        })
        request.end()
      })
    })
  })

  describe('threshold', function () {
    it('should not compress responses below the threshold size', function (done) {
      var server = createServer({ threshold: '1kb' }, function (req, res) {
        res.setHeader('Content-Type', 'text/plain')
        res.setHeader('Content-Length', '12')
        res.end('hello, world')
      })

      request(server)
        .get('/')
        .set('Accept-Encoding', 'gzip')
        .expect(shouldNotHaveHeader('Content-Encoding'))
        .expect(200, done)
    })

    it('should compress responses above the threshold size', function (done) {
      var server = createServer({ threshold: '1kb' }, function (req, res) {
        res.setHeader('Content-Type', 'text/plain')
        res.setHeader('Content-Length', '2048')
        res.end(Buffer.alloc(2048))
      })

      request(server)
        .get('/')
        .set('Accept-Encoding', 'gzip')
        .expect('Content-Encoding', 'gzip', done)
    })

    it('should compress when streaming without a content-length', function (done) {
      var server = createServer({ threshold: '1kb' }, function (req, res) {
        res.setHeader('Content-Type', 'text/plain')
        res.write('hello, ')
        setTimeout(function () {
          res.end('world')
        }, 10)
      })

      request(server)
        .get('/')
        .set('Accept-Encoding', 'gzip')
        .expect('Content-Encoding', 'gzip', done)
    })

    it('should not compress when streaming and content-length is lower than threshold', function (done) {
      var server = createServer({ threshold: '1kb' }, function (req, res) {
        res.setHeader('Content-Type', 'text/plain')
        res.setHeader('Content-Length', '12')
        res.write('hello, ')
        setTimeout(function () {
          res.end('world')
        }, 10)
      })

      request(server)
        .get('/')
        .set('Accept-Encoding', 'gzip')
        .expect(shouldNotHaveHeader('Content-Encoding'))
        .expect(200, done)
    })

    it('should compress when streaming and content-length is larger than threshold', function (done) {
      var server = createServer({ threshold: '1kb' }, function (req, res) {
        res.setHeader('Content-Type', 'text/plain')
        res.setHeader('Content-Length', '2048')
        res.write(Buffer.alloc(1024))
        setTimeout(function () {
          res.end(Buffer.alloc(1024))
        }, 10)
      })

      request(server)
        .get('/')
        .set('Accept-Encoding', 'gzip')
        .expect('Content-Encoding', 'gzip', done)
    })

    // res.end(str, encoding) broken in node.js 0.8
    var run = /^v0\.8\./.test(process.version) ? it.skip : it
    run('should handle writing hex data', function (done) {
      var server = createServer({ threshold: 6 }, function (req, res) {
        res.setHeader('Content-Type', 'text/plain')
        res.end('2e2e2e2e', 'hex')
      })

      request(server)
        .get('/')
        .set('Accept-Encoding', 'gzip')
        .expect(shouldNotHaveHeader('Content-Encoding'))
        .expect(200, '....', done)
    })

    it('should consider res.end() as 0 length', function (done) {
      var server = createServer({ threshold: 1 }, function (req, res) {
        res.setHeader('Content-Type', 'text/plain')
        res.end()
      })

      request(server)
        .get('/')
        .set('Accept-Encoding', 'gzip')
        .expect(shouldNotHaveHeader('Content-Encoding'))
        .expect(200, '', done)
    })

    it('should work with res.end(null)', function (done) {
      var server = createServer({ threshold: 1000 }, function (req, res) {
        res.setHeader('Content-Type', 'text/plain')
        res.end(null)
      })

      request(server)
        .get('/')
        .set('Accept-Encoding', 'gzip')
        .expect(shouldNotHaveHeader('Content-Encoding'))
        .expect(200, '', done)
    })
  })

  describe('when "Accept-Encoding: gzip"', function () {
    it('should respond with gzip', function (done) {
      var server = createServer({ threshold: 0 }, function (req, res) {
        res.setHeader('Content-Type', 'text/plain')
        res.end('hello, world')
      })

      request(server)
        .get('/')
        .set('Accept-Encoding', 'gzip')
        .expect('Content-Encoding', 'gzip', done)
    })

    it('should return false writing after end', function (done) {
      var server = createServer({ threshold: 0 }, function (req, res) {
        res.setHeader('Content-Type', 'text/plain')
        res.end('hello, world')
        assert.ok(res.write() === false)
        assert.ok(res.end() === false)
      })

      request(server)
        .get('/')
        .set('Accept-Encoding', 'gzip')
        .expect('Content-Encoding', 'gzip', done)
    })
  })

  describe('when "Accept-Encoding: deflate"', function () {
    it('should respond with deflate', function (done) {
      var server = createServer({ threshold: 0 }, function (req, res) {
        res.setHeader('Content-Type', 'text/plain')
        res.end('hello, world')
      })

      request(server)
        .get('/')
        .set('Accept-Encoding', 'deflate')
        .expect('Content-Encoding', 'deflate', done)
    })
  })

  describe('when "Accept-Encoding: br"', function () {
    brotli('should respond with br', function (done) {
      var server = createServer({ threshold: 0 }, function (req, res) {
        res.setHeader('Content-Type', 'text/plain')
        res.end('hello, world')
      })

      request(server)
        .get('/')
        .set('Accept-Encoding', 'br')
        .expect('Content-Encoding', 'br', done)
    })
  })

  describe('when "Accept-Encoding: br" and passing compression level', function () {
    brotli('should respond with br', function (done) {
      var params = {}
      params[zlib.constants.BROTLI_PARAM_QUALITY] = 11

      var server = createServer({ threshold: 0, brotli: { params: params } }, function (req, res) {
        res.setHeader('Content-Type', 'text/plain')
        res.end('hello, world')
      })

      request(server)
        .get('/')
        .set('Accept-Encoding', 'br')
        .expect('Content-Encoding', 'br', done)
    })

    brotli('shouldn\'t break compression when gzip is requested', function (done) {
      var params = {}
      params[zlib.constants.BROTLI_PARAM_QUALITY] = 8

      var server = createServer({ threshold: 0, brotli: { params: params } }, function (req, res) {
        res.setHeader('Content-Type', 'text/plain')
        res.end('hello, world')
      })

      request(server)
        .get('/')
        .set('Accept-Encoding', 'gzip')
        .expect('Content-Encoding', 'gzip', done)
    })
  })

  describe('when "Accept-Encoding: gzip, deflate"', function () {
    it('should respond with gzip', function (done) {
      var server = createServer({ threshold: 0 }, function (req, res) {
        res.setHeader('Content-Type', 'text/plain')
        res.end('hello, world')
      })

      request(server)
        .get('/')
        .set('Accept-Encoding', 'gzip, deflate')
        .expect('Content-Encoding', 'gzip', done)
    })
  })

  describe('when "Accept-Encoding: deflate, gzip"', function () {
    it('should respond with gzip', function (done) {
      var server = createServer({ threshold: 0 }, function (req, res) {
        res.setHeader('Content-Type', 'text/plain')
        res.end('hello, world')
      })

      request(server)
        .get('/')
        .set('Accept-Encoding', 'deflate, gzip')
        .expect('Content-Encoding', 'gzip', done)
    })
  })

  describe('when "Accept-Encoding: gzip, br"', function () {
    var brotli = hasBrotliSupport ? it : it.skip
    brotli('should respond with br', function (done) {
      var server = createServer({ threshold: 0 }, function (req, res) {
        res.setHeader('Content-Type', 'text/plain')
        res.end('hello, world')
      })

      request(server)
        .get('/')
        .set('Accept-Encoding', 'gzip, br')
        .expect('Content-Encoding', 'br', done)
    })

    brotli = hasBrotliSupport ? it.skip : it

    brotli('should respond with gzip', function (done) {
      var server = createServer({ threshold: 0 }, function (req, res) {
        res.setHeader('Content-Type', 'text/plain')
        res.end('hello, world')
      })

      request(server)
        .get('/')
        .set('Accept-Encoding', 'br, gzip')
        .expect('Content-Encoding', 'gzip', done)
    })
  })

  describe('when "Accept-Encoding: deflate, gzip, br"', function () {
    brotli('should respond with br', function (done) {
      var server = createServer({ threshold: 0 }, function (req, res) {
        res.setHeader('Content-Type', 'text/plain')
        res.end('hello, world')
      })

      request(server)
        .get('/')
        .set('Accept-Encoding', 'deflate, gzip, br')
        .expect('Content-Encoding', 'br', done)
    })
  })

  describe('when "Accept-Encoding: gzip;q=1, br;q=0.3"', function () {
    brotli('should respond with gzip', function (done) {
      var server = createServer({ threshold: 0 }, function (req, res) {
        res.setHeader('Content-Type', 'text/plain')
        res.end('hello, world')
      })

      request(server)
        .get('/')
        .set('Accept-Encoding', 'gzip;q=1, br;q=0.3')
        .expect('Content-Encoding', 'gzip', done)
    })
  })

  describe('when "Accept-Encoding: gzip, br;q=0.8"', function () {
    brotli('should respond with gzip', function (done) {
      var server = createServer({ threshold: 0 }, function (req, res) {
        res.setHeader('Content-Type', 'text/plain')
        res.end('hello, world')
      })

      request(server)
        .get('/')
        .set('Accept-Encoding', 'gzip, br;q=0.8')
        .expect('Content-Encoding', 'gzip', done)
    })
  })

  describe('when "Accept-Encoding: gzip;q=0.001"', function () {
    brotli('should respond with gzip', function (done) {
      var server = createServer({ threshold: 0 }, function (req, res) {
        res.setHeader('Content-Type', 'text/plain')
        res.end('hello, world')
      })

      request(server)
        .get('/')
        .set('Accept-Encoding', 'gzip;q=0.001')
        .expect('Content-Encoding', 'gzip', done)
    })
  })

  describe('when "Accept-Encoding: deflate, br"', function () {
    brotli('should respond with br', function (done) {
      var server = createServer({ threshold: 0 }, function (req, res) {
        res.setHeader('Content-Type', 'text/plain')
        res.end('hello, world')
      })

      request(server)
        .get('/')
        .set('Accept-Encoding', 'deflate, br')
        .expect('Content-Encoding', 'br', done)
    })
  })

  describe('when "Cache-Control: no-transform" response header', function () {
    it('should not compress response', function (done) {
      var server = createServer({ threshold: 0 }, function (req, res) {
        res.setHeader('Cache-Control', 'no-transform')
        res.setHeader('Content-Type', 'text/plain')
        res.end('hello, world')
      })

      request(server)
        .get('/')
        .set('Accept-Encoding', 'gzip')
        .expect('Cache-Control', 'no-transform')
        .expect(shouldNotHaveHeader('Content-Encoding'))
        .expect(200, 'hello, world', done)
    })

    ;['No-Transform', 'NO-TRANSFORM', 'public, No-Transform, max-age=60'].forEach(function (value) {
      it('should not compress response when "Cache-Control: ' + value + '"', function (done) {
        var server = createServer({ threshold: 0 }, function (req, res) {
          res.setHeader('Cache-Control', value)
          res.setHeader('Content-Type', 'text/plain')
          res.end('hello, world')
        })

        request(server)
          .get('/')
          .set('Accept-Encoding', 'gzip')
          .expect('Cache-Control', value)
          .expect(shouldNotHaveHeader('Content-Encoding'))
          .expect(200, 'hello, world', done)
      })
    })

    it('should not set Vary headerh', function (done) {
      var server = createServer({ threshold: 0 }, function (req, res) {
        res.setHeader('Cache-Control', 'no-transform')
        res.setHeader('Content-Type', 'text/plain')
        res.end('hello, world')
      })

      request(server)
        .get('/')
        .set('Accept-Encoding', 'gzip')
        .expect('Cache-Control', 'no-transform')
        .expect(shouldNotHaveHeader('Vary'))
        .expect(200, done)
    })
  })

  describe('.filter', function () {
    it('should be a function', function () {
      assert.strictEqual(typeof compression.filter, 'function')
    })

    it('should return false on empty response', function (done) {
      var server = http.createServer(function (req, res) {
        res.end(String(compression.filter(req, res)))
      })

      request(server)
        .get('/')
        .expect(200, 'false', done)
    })

    it('should return true for "text/plain"', function (done) {
      var server = http.createServer(function (req, res) {
        res.setHeader('Content-Type', 'text/plain')
        res.end(String(compression.filter(req, res)))
      })

      request(server)
        .get('/')
        .expect(200, 'true', done)
    })

    it('should return false for "application/x-bogus"', function (done) {
      var server = http.createServer(function (req, res) {
        res.setHeader('Content-Type', 'application/x-bogus')
        res.end(String(compression.filter(req, res)))
      })

      request(server)
        .get('/')
        .expect(200, 'false', done)
    })
  })

  describe('res.flush()', function () {
    it('should always be present', function (done) {
      var server = createServer(null, function (req, res) {
        res.statusCode = typeof res.flush === 'function'
          ? 200
          : 500
        res.flush()
        res.end()
      })

      request(server)
        .get('/')
        .expect(200, done)
    })

    it('should flush the response', function (done) {
      var chunks = 0
      var next
      var server = createServer({ threshold: 0 }, function (req, res) {
        next = writeAndFlush(res, 2, Buffer.alloc(1024))
        res.setHeader('Content-Type', 'text/plain')
        res.setHeader('Content-Length', '2048')
        next()
      })

      function onchunk (chunk) {
        assert.ok(chunks++ < 2)
        assert.strictEqual(chunk.length, 1024)
        next()
      }

      request(server)
        .get('/')
        .set('Accept-Encoding', 'gzip')
        .request()
        .on('response', unchunk('gzip', onchunk, function (err) {
          if (err) return done(err)
          server.close(done)
        }))
        .end()
    })

    it('should flush small chunks for gzip', function (done) {
      var chunks = 0
      var next
      var server = createServer({ threshold: 0 }, function (req, res) {
        next = writeAndFlush(res, 2, Buffer.from('..'))
        res.setHeader('Content-Type', 'text/plain')
        next()
      })

      function onchunk (chunk) {
        assert.ok(chunks++ < 20)
        assert.strictEqual(chunk.toString(), '..')
        next()
      }

      request(server)
        .get('/')
        .set('Accept-Encoding', 'gzip')
        .request()
        .on('response', unchunk('gzip', onchunk, function (err) {
          if (err) return done(err)
          server.close(done)
        }))
        .end()
    })

    brotli('should flush small chunks for brotli', function (done) {
      var chunks = 0
      var next
      var server = createServer({ threshold: 0 }, function (req, res) {
        next = writeAndFlush(res, 2, Buffer.from('..'))
        res.setHeader('Content-Type', 'text/plain')
        next()
      })

      function onchunk (chunk) {
        assert.ok(chunks++ < 20)
        assert.strictEqual(chunk.toString(), '..')
        next()
      }

      request(server)
        .get('/')
        .set('Accept-Encoding', 'br')
        .request()
        .on('response', unchunk('br', onchunk, function (err) {
          if (err) return done(err)
          server.close(done)
        }))
        .end()
    })

    it('should flush small chunks for deflate', function (done) {
      var chunks = 0
      var next
      var server = createServer({ threshold: 0 }, function (req, res) {
        next = writeAndFlush(res, 2, Buffer.from('..'))
        res.setHeader('Content-Type', 'text/plain')
        next()
      })

      function onchunk (chunk) {
        assert.ok(chunks++ < 20)
        assert.strictEqual(chunk.toString(), '..')
        next()
      }

      request(server)
        .get('/')
        .set('Accept-Encoding', 'deflate')
        .request()
        .on('response', unchunk('deflate', onchunk, function (err) {
          if (err) return done(err)
          server.close(done)
        }))
        .end()
    })
  })

  describe('enforceEncoding', function () {
    it('should compress the provided encoding and not the default encoding', function (done) {
      var server = createServer({ threshold: 0, enforceEncoding: 'deflate' }, function (req, res) {
        res.setHeader('Content-Type', 'text/plain')
        res.end('hello, world')
      })

      request(server)
        .get('/')
        .set('Accept-Encoding', 'gzip')
        .expect('Content-Encoding', 'gzip')
        .expect(200, 'hello, world', done)
    })

    it('should not compress when enforceEncoding is identity', function (done) {
      var server = createServer({ threshold: 0, enforceEncoding: 'identity' }, function (req, res) {
        res.setHeader('Content-Type', 'text/plain')
        res.end('hello, world')
      })

      request(server)
        .get('/')
        .set('Accept-Encoding', '')
        .expect(shouldNotHaveHeader('Content-Encoding'))
        .expect(200, 'hello, world', done)
    })

    it('should compress when enforceEncoding is gzip', function (done) {
      var server = createServer({ threshold: 0, enforceEncoding: 'gzip' }, function (req, res) {
        res.setHeader('Content-Type', 'text/plain')
        res.end('hello, world')
      })

      request(server)
        .get('/')
        .set('Accept-Encoding', '')
        .expect('Content-Encoding', 'gzip')
        .expect(200, 'hello, world', done)
    })

    it('should compress when enforceEncoding is deflate', function (done) {
      var server = createServer({ threshold: 0, enforceEncoding: 'deflate' }, function (req, res) {
        res.setHeader('Content-Type', 'text/plain')
        res.end('hello, world')
      })

      request(server)
        .get('/')
        .set('Accept-Encoding', '')
        .expect('Content-Encoding', 'deflate')
        .expect(200, 'hello, world', done)
    })

    brotli('should compress when enforceEncoding is brotli', function (done) {
      var server = createServer({ threshold: 0, enforceEncoding: 'br' }, function (req, res) {
        res.setHeader('Content-Type', 'text/plain')
        res.end('hello, world')
      })

      request(server)
        .get('/')
        .set('Accept-Encoding', '')
        .expect('Content-Encoding', 'br')
        .expect(200, done)
    })

    it('should not compress when enforceEncoding is unknown', function (done) {
      var server = createServer({ threshold: 0, enforceEncoding: 'bogus' }, function (req, res) {
        res.setHeader('Content-Type', 'text/plain')
        res.end('hello, world')
      })

      request(server)
        .get('/')
        .set('Accept-Encoding', '')
        .expect(shouldNotHaveHeader('Content-Encoding'))
        .expect(200, 'hello, world', done)
    })

    it('should not compress when enforceEnconding is *', function (done) {
      var server = createServer({ threshold: 0, enforceEncoding: '*' }, function (req, res) {
        res.setHeader('Content-Type', 'text/plain')
        res.end('hello, world')
      })

      request(server)
        .get('/')
        .set('Accept-Encoding', '')
        .expect(shouldNotHaveHeader('Content-Encoding'))
        .expect(200, done)
    })
  })

  describe('compressed response cache', function () {
    it('should populate the cache on first response and serve cached bytes on the second', function (done) {
      var compressCount = 0
      var originalGzip = zlib.createGzip
      var body = Buffer.alloc(2048, 'a')
      var server = createServer({ threshold: 0 }, function (req, res) {
        res.setHeader('Content-Type', 'text/plain')
        res.setHeader('ETag', '"v1"')
        res.end(body)
      })
      server.listen(0)

      Object.defineProperty(zlib, 'createGzip', {
        configurable: true,
        value: function () {
          compressCount++
          return originalGzip.apply(this, arguments)
        }
      })

      // first request compresses and registers the complete payload
      request(server)
        .get('/')
        .set('Accept-Encoding', 'gzip')
        .expect('Content-Encoding', 'gzip')
        .expect(200, body.toString())
        .end(function (err) {
          if (err) return cleanup(err)
          assert.strictEqual(compressCount, 1, 'first response compresses once')

          // second request is served from the cache, no new zlib stream
          request(server)
            .get('/')
            .set('Accept-Encoding', 'gzip')
            .expect('Content-Encoding', 'gzip')
            .expect(200, body.toString())
            .end(function (err2) {
              if (err2) return cleanup(err2)
              assert.strictEqual(compressCount, 1, 'second response is served from the cache')
              verifyWireBytes(cleanup)
            })
        })

      // confirm the on-the-wire payload is gzip with an exact Content-Length
      // on both the compressed first response and the cached second one
      function verifyWireBytes (cb) {
        var seen = 0
        var expected = 2
        for (var i = 0; i < expected; i++) {
          httpGetGzip(function (err, res, chunks) {
            if (err) return cb(err)
            var wire = Buffer.concat(chunks)
            assert.strictEqual(res.headers['content-encoding'], 'gzip')
            assert.strictEqual(Number(res.headers['content-length']), wire.length)
            assert.deepStrictEqual(zlib.gunzipSync(wire), body)
            if (++seen === expected) {
              cb()
            }
          })
        }
      }

      function httpGetGzip (cb) {
        var port = server.address().port
        var req = http.request({ port: port, headers: { 'Accept-Encoding': 'gzip' } }, function (res) {
          var chunks = []
          res.on('data', function (chunk) { chunks.push(chunk) })
          res.on('end', function () { cb(null, res, chunks) })
          res.on('error', cb)
        })
        req.on('error', cb)
        req.end()
      }

      function cleanup (err) {
        Object.defineProperty(zlib, 'createGzip', {
          configurable: true,
          value: originalGzip
        })
        server.close(function () {
          done(err)
        })
      }
    })

    it('should not serve stale bytes when the response validator changes', function (done) {
      var version = 'v1'
      var server = createServer({ threshold: 0 }, function (req, res) {
        res.setHeader('Content-Type', 'text/plain')
        res.setHeader('ETag', '"' + version + '"')
        res.end(Buffer.alloc(2048, version === 'v1' ? 'a' : 'b'))
      })
      server.listen(0)

      rawGzip(server, function (err, first) {
        if (err) return done(err)

        version = 'v2'
        rawGzip(server, function (err2, second) {
          if (err2) return done(err2)

          assert.notDeepStrictEqual(second, first, 'new ETag yields a new key and new bytes')
          assert.strictEqual(zlib.gunzipSync(second).toString(), Buffer.alloc(2048, 'b').toString())
          server.close(done)
        })
      })
    })

    it('should not cache responses without a validator', function (done) {
      var compressCount = 0
      var originalGzip = zlib.createGzip
      var server = createServer({ threshold: 0 }, function (req, res) {
        res.setHeader('Content-Type', 'text/plain')
        res.end(Buffer.alloc(2048, 'a'))
      })

      Object.defineProperty(zlib, 'createGzip', {
        configurable: true,
        value: function () {
          compressCount++
          return originalGzip.apply(this, arguments)
        }
      })

      request(server)
        .get('/')
        .set('Accept-Encoding', 'gzip')
        .expect(200)
        .end(function (err) {
          if (err) return cleanup(err)

          request(server)
            .get('/')
            .set('Accept-Encoding', 'gzip')
            .expect(200)
            .end(function (err2) {
              if (err2) return cleanup(err2)
              assert.strictEqual(compressCount, 2, 'both responses are compressed')
              cleanup()
            })
        })

      function cleanup (err) {
        Object.defineProperty(zlib, 'createGzip', {
          configurable: true,
          value: originalGzip
        })
        server.close(function () {
          done(err)
        })
      }
    })

    it('should not cache private responses or responses setting a cookie', function (done) {
      var compressCount = 0
      var originalGzip = zlib.createGzip
      var useCookie = false
      var server = createServer({ threshold: 0 }, function (req, res) {
        res.setHeader('Content-Type', 'text/plain')
        res.setHeader('ETag', '"v1"')
        if (useCookie) {
          res.setHeader('Set-Cookie', 'sid=abc')
        } else {
          res.setHeader('Cache-Control', 'private')
        }
        res.end(Buffer.alloc(2048, 'a'))
      })

      Object.defineProperty(zlib, 'createGzip', {
        configurable: true,
        value: function () {
          compressCount++
          return originalGzip.apply(this, arguments)
        }
      })

      request(server)
        .get('/')
        .set('Accept-Encoding', 'gzip')
        .expect(200)
        .end(function (err) {
          if (err) return cleanup(err)

          useCookie = true
          request(server)
            .get('/')
            .set('Accept-Encoding', 'gzip')
            .expect(200)
            .end(function (err2) {
              if (err2) return cleanup(err2)
              assert.strictEqual(compressCount, 2, 'private and cookie responses are never cached')
              cleanup()
            })
        })

      function cleanup (err) {
        Object.defineProperty(zlib, 'createGzip', {
          configurable: true,
          value: originalGzip
        })
        server.close(function () {
          done(err)
        })
      }
    })

    it('should evict least-recently-used entries when the byte budget is exceeded', function () {
      var cache = new compression.ResponseCache(4096)
      var entry = function (size) {
        return { body: Buffer.alloc(size), headers: {} }
      }

      cache.set('a', entry(2048))
      cache.set('b', entry(2048))
      assert.strictEqual(cache.size, 4096)

      // touch "a" so "b" becomes the least-recently-used entry
      assert.ok(cache.get('a') !== null)
      cache.set('c', entry(2048))

      assert.ok(cache.get('a') !== null, 'recently used entry retained')
      assert.strictEqual(cache.get('b'), null, 'least-recently-used entry evicted')
      assert.ok(cache.get('c') !== null)
      assert.strictEqual(cache.size, 4096)
    })

    it('should not store entries larger than the byte budget', function () {
      var cache = new compression.ResponseCache(1024)
      cache.set('big', { body: Buffer.alloc(2048), headers: {} })

      assert.strictEqual(cache.get('big'), null)
      assert.strictEqual(cache.size, 0)
    })

    it('should not cache cacheable responses below the threshold', function (done) {
      var compressCount = 0
      var originalGzip = zlib.createGzip
      var server = createServer({ threshold: 4096 }, function (req, res) {
        res.setHeader('Content-Type', 'text/plain')
        res.setHeader('ETag', '"v1"')
        res.end('small')
      })

      Object.defineProperty(zlib, 'createGzip', {
        configurable: true,
        value: function () {
          compressCount++
          return originalGzip.apply(this, arguments)
        }
      })

      request(server)
        .get('/')
        .set('Accept-Encoding', 'gzip')
        .expect(shouldNotHaveHeader('Content-Encoding'))
        .expect(200, 'small')
        .end(function (err) {
          if (err) return cleanup(err)

          request(server)
            .get('/')
            .set('Accept-Encoding', 'gzip')
            .expect(shouldNotHaveHeader('Content-Encoding'))
            .expect(200, 'small')
            .end(function (err2) {
              if (err2) return cleanup(err2)
              assert.strictEqual(compressCount, 0, 'below-threshold responses never compress')
              cleanup()
            })
        })

      function cleanup (err) {
        Object.defineProperty(zlib, 'createGzip', {
          configurable: true,
          value: originalGzip
        })
        server.close(function () {
          done(err)
        })
      }
    })

    it('should disable caching when cacheMaxBytes is 0', function (done) {
      var compressCount = 0
      var originalGzip = zlib.createGzip
      var server = createServer({ threshold: 0, cacheMaxBytes: 0 }, function (req, res) {
        res.setHeader('Content-Type', 'text/plain')
        res.setHeader('ETag', '"v1"')
        res.end(Buffer.alloc(2048, 'a'))
      })

      Object.defineProperty(zlib, 'createGzip', {
        configurable: true,
        value: function () {
          compressCount++
          return originalGzip.apply(this, arguments)
        }
      })

      request(server)
        .get('/')
        .set('Accept-Encoding', 'gzip')
        .expect(200)
        .end(function (err) {
          if (err) return cleanup(err)

          request(server)
            .get('/')
            .set('Accept-Encoding', 'gzip')
            .expect(200)
            .end(function (err2) {
              if (err2) return cleanup(err2)
              assert.strictEqual(compressCount, 2, 'caching is disabled so every response compresses')
              cleanup()
            })
        })

      function cleanup (err) {
        Object.defineProperty(zlib, 'createGzip', {
          configurable: true,
          value: originalGzip
        })
        server.close(function () {
          done(err)
        })
      }
    })
  })
})

function createServer (opts, fn) {
  var _compression = compression(opts)
  return http.createServer(function (req, res) {
    _compression(req, res, function (err) {
      if (err) {
        res.statusCode = err.status || 500
        res.end(err.message)
        return
      }

      fn(req, res)
    })
  })
}

// Issue a raw gzip request and return the unmodified on-the-wire body,
// bypassing superagent's automatic content-encoding decompression.
function rawGzip (server, callback) {
  var port = server.address().port
  var req = http.request({ port: port, headers: { 'Accept-Encoding': 'gzip' } }, function (res) {
    var chunks = []
    res.on('data', function (chunk) {
      chunks.push(chunk)
    })
    res.on('end', function () {
      callback(null, Buffer.concat(chunks), res)
    })
    res.on('error', callback)
  })
  req.on('error', callback)
  req.end()
}

// Assert that the compression stream is destroyed when the response closes
// prematurely (client disconnects mid-response), so the native zlib resources
// are released. The stream is captured by wrapping the zlib factory, as its
// destroyed state is not observable from the client.
// @see https://github.com/expressjs/compression/security/advisories/GHSA-vc2v-76pw-4v95
function assertDestroyedOnClose (createName, acceptEncoding, done) {
  var original = zlib[createName]
  var stream
  var cleaned = false

  Object.defineProperty(zlib, createName, {
    configurable: true,
    value: function () {
      stream = original.apply(this, arguments)
      // Record whichever cleanup method the middleware invokes, so the
      // assertion holds on old Node.js versions that expose close() but not
      // destroy()/destroyed.
      wrapCleanup(stream, function () {
        cleaned = true
      })
      return stream
    }
  })

  var server = createServer({ threshold: 0 }, function (req, res) {
    res.setHeader('Content-Type', 'text/plain')
    var timer = setInterval(function () {
      res.write(Buffer.alloc(128 * 1024))
    }, 5)
    res.once('close', function () {
      clearInterval(timer)
      setImmediate(function () {
        var err = null
        try {
          assert.ok(stream)
          assert.strictEqual(cleaned, true)
        } catch (e) {
          err = e
        }
        Object.defineProperty(zlib, createName, {
          configurable: true,
          value: original
        })
        server.close(function () {
          done(err)
        })
      })
    })
  })

  request(server)
    .get('/')
    .set('Accept-Encoding', acceptEncoding)
    .request()
    .on('response', function (res) {
      res.once('data', function () {
        res.destroy()
      })
    })
    .on('error', function () {})
    .end()
}

// Wrap the stream's cleanup methods so a test can observe that the middleware
// released it. destroy() exists from Node.js 8.0.0; older versions (0.8 to
// 7.x) expose close() instead, so wrap whichever is present.
function wrapCleanup (stream, onCleanup) {
  var methods = ['destroy', 'close']
  methods.forEach(function (name) {
    var original = stream[name]
    if (typeof original !== 'function') {
      return
    }
    stream[name] = function () {
      onCleanup()
      return original.apply(this, arguments)
    }
  })
}

function createHttp2Server (opts, fn) {
  var _compression = compression(opts)
  var server = http2.createServer(function (req, res) {
    _compression(req, res, function (err) {
      if (err) {
        res.statusCode = err.status || 500
        res.end(err.message)
        return
      }

      fn(req, res)
    })
  })
  server.listen(0, '127.0.0.1')
  return server
}

function createHttp2Client (port) {
  return http2.connect('http://127.0.0.1:' + port)
}

function closeHttp2 (client, server, callback) {
  if (typeof client.shutdown === 'function') {
    // this is the node v8.x way of closing the connections
    client.shutdown({}, function () {
      server.close(function () {
        callback()
      })
    })
  } else {
    // this is the node v9.x onwards way of closing the connections
    client.close(function () {
      // force existing connections to time out after 1ms.
      // this is done to force the server to close in some cases where it wouldn't do it otherwise.
      server.close(function () {
        callback()
      })
    })
  }
}

function shouldHaveBodyLength (length) {
  return function (res) {
    assert.strictEqual(res.text.length, length, 'should have body length of ' + length)
  }
}

function shouldNotHaveHeader (header) {
  return function (res) {
    assert.ok(!(header.toLowerCase() in res.headers), 'should not have header ' + header)
  }
}

function writeAndFlush (stream, count, buf) {
  var writes = 0

  return function () {
    if (writes++ >= count) return
    if (writes === count) return stream.end(buf)
    stream.write(buf)
    stream.flush()
  }
}

function unchunk (encoding, onchunk, onend) {
  return function (res) {
    var stream

    assert.strictEqual(res.headers['content-encoding'], encoding)

    switch (encoding) {
      case 'deflate':
        stream = res.pipe(zlib.createInflate())
        break
      case 'gzip':
        stream = res.pipe(zlib.createGunzip())
        break
      case 'br':
        stream = res.pipe(zlib.createBrotliDecompress())
        break
    }

    stream.on('data', onchunk)
    stream.on('end', onend)
  }
}
