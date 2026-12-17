import 'dart:convert';
import 'dart:typed_data';

// Hash canônico IDÊNTICO ao do servidor (servidor/src/historico.js: canonico/sha/hashDe), para o app
// reconciliar com GET /historico/estado?detalhe=1 e reenviar só o que diverge.
//
// Canônico = JSON com chaves ordenadas, sem espaços, números como o JavaScript os escreve
// (22.0 -> 22) e SHA-256 em hexadecimal minúsculo. Implementado aqui para não depender de pacote novo.

const _k = <int>[
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
];

String sha256Hex(List<int> entrada) {
  const m = 0xffffffff;
  int rotr(int x, int n) => ((x >> n) | (x << (32 - n))) & m;
  final h = <int>[
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
  ];
  final len = entrada.length;
  final total = ((len + 9 + 63) ~/ 64) * 64;
  final b = Uint8List(total)..setRange(0, len, entrada);
  b[len] = 0x80;
  final bits = len * 8;
  for (var i = 0; i < 8; i++) {
    b[total - 1 - i] = (bits >> (8 * i)) & 0xff;
  }
  final w = List<int>.filled(64, 0);
  for (var off = 0; off < total; off += 64) {
    for (var i = 0; i < 16; i++) {
      w[i] = (b[off + 4 * i] << 24) | (b[off + 4 * i + 1] << 16) | (b[off + 4 * i + 2] << 8) | b[off + 4 * i + 3];
    }
    for (var i = 16; i < 64; i++) {
      final s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >> 3);
      final s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) & m;
    }
    var a = h[0], bb = h[1], c = h[2], d = h[3], e = h[4], f = h[5], g = h[6], hh = h[7];
    for (var i = 0; i < 64; i++) {
      final s1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      final ch = (e & f) ^ ((~e & m) & g);
      final t1 = (hh + s1 + ch + _k[i] + w[i]) & m;
      final s0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      final maj = (a & bb) ^ (a & c) ^ (bb & c);
      final t2 = (s0 + maj) & m;
      hh = g; g = f; f = e; e = (d + t1) & m; d = c; c = bb; bb = a; a = (t1 + t2) & m;
    }
    h[0] = (h[0] + a) & m; h[1] = (h[1] + bb) & m; h[2] = (h[2] + c) & m; h[3] = (h[3] + d) & m;
    h[4] = (h[4] + e) & m; h[5] = (h[5] + f) & m; h[6] = (h[6] + g) & m; h[7] = (h[7] + hh) & m;
  }
  return h.map((x) => x.toRadixString(16).padLeft(8, '0')).join();
}

/// Número como o JSON.stringify do JavaScript (inteiro sem ".0").
String _numeroJs(num n) {
  if (n is int) return '$n';
  if (n.isNaN || n.isInfinite) return 'null';
  if (n == n.truncateToDouble() && n.abs() < 1e21) return n.truncate().toString();
  return n.toString();
}

/// JSON com chaves ordenadas (igual ao `canonico` do servidor).
String canonico(Object? v) {
  final sb = StringBuffer();
  void esc(Object? x) {
    if (x == null) {
      sb.write('null');
    } else if (x is bool) {
      sb.write(x ? 'true' : 'false');
    } else if (x is num) {
      sb.write(_numeroJs(x));
    } else if (x is String) {
      sb.write(jsonEncode(x));
    } else if (x is List) {
      sb.write('[');
      for (var i = 0; i < x.length; i++) {
        if (i > 0) sb.write(',');
        esc(x[i]);
      }
      sb.write(']');
    } else if (x is Map) {
      final chaves = x.keys.map((k) => '$k').toList()..sort();
      sb.write('{');
      for (var i = 0; i < chaves.length; i++) {
        if (i > 0) sb.write(',');
        sb.write(jsonEncode(chaves[i]));
        sb.write(':');
        esc(x[chaves[i]]);
      }
      sb.write('}');
    } else {
      esc(x.toString());
    }
  }

  esc(v);
  return sb.toString();
}

String hashDe(Object? v) => sha256Hex(utf8.encode(canonico(v)));

// ---- Os mesmos recortes que o servidor usa em historico.js ----

/// hashSessao: só o que identifica o treino e as séries (o esforço não entra).
String hashSessaoEnviada(Map<String, Object?> s) => hashDe({
      'id': s['id'], 'fichaId': s['fichaId'], 'inicio': s['inicio'], 'fim': s['fim'],
      'duracaoMs': s['duracaoMs'], 'cargas': s['cargas'], 'seriesRealizadas': s['seriesRealizadas'],
    });

String hashVersaoFicha(Object? ficha) => hashDe(ficha);

String hashMedida(Map<String, Object?> m) => hashDe([m['data'], m['pesoKg'], m['gorduraPct'], m['cinturaCm']]);

String hashSugestao(Map<String, Object?> g) => hashDe([g['estado'], g['decididoEm'], g['acao']]);
