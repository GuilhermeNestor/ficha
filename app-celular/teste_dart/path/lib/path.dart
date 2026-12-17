String join(String a, [String? b, String? c, String? d]) {
  final partes = [a, if (b != null) b, if (c != null) c, if (d != null) d];
  return partes.join('/');
}

String basename(String p) {
  final i = p.lastIndexOf('/');
  return i < 0 ? p : p.substring(i + 1);
}
