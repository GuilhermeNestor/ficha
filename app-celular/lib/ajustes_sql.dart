/// Acesso mínimo aos ajustes do SQLite (o Banco implementa; testes usam um mapa).
/// Arquivo à parte, sem dependência de Flutter, para o Banco continuar rodando nas verificações em Dart puro.
abstract class AjustesSql {
  Future<String?> ajuste(String chave);
  Future<void> definirAjuste(String chave, String? valor);

  /// Remove do arquivo as páginas livres (onde um valor apagado ainda poderia estar): checkpoint do WAL + VACUUM.
  Future<void> expurgarApagados();
}
