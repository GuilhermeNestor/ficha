import 'banco.dart';
import 'sincronia.dart';

/// Liga o motor de sincronização ao SQLite do app.
class RepositorioBanco implements RepositorioSync {
  RepositorioBanco([Banco? banco]) : _b = banco ?? Banco.instancia;
  final Banco _b;

  @override
  Future<String?> ajuste(String chave) => _b.ajuste(chave);
  @override
  Future<void> definirAjuste(String chave, String? valor) => _b.definirAjuste(chave, valor);
  @override
  Future<Json> prepararEnvio() => _b.prepararEnvioHistorico();
  @override
  Future<void> marcarEnviado(Map<String, String> marcas) => _b.marcarEnviado(marcas);
  @override
  Future<void> esquecerEnvios() => _b.esquecerEnvios();
  @override
  Future<Map<String, Map<String, String>>> hashesLocais() => _b.hashesLocais();
  @override
  Future<void> invalidar(List<String> chaves) => _b.invalidar(chaves);
  @override
  Future<void> guardarConflitos(List<Json> conflitos) => _b.guardarConflitos(conflitos);
  @override
  Future<void> guardarRejeitados(List<Json> rejeitados) => _b.guardarRejeitados(rejeitados);
  @override
  Future<Map<String, String>> decisoesDeConflito() => _b.decisoesDeConflito();
  @override
  Future<void> conflitoResolvido(String id) => _b.conflitoResolvido(id);
  @override
  Future<Map<String, int>> enviadosPorTipo() => _b.enviadosPorTipo();
  @override
  Future<int?> ultimoTreinoMs() => _b.ultimoTreinoMs();
  @override
  Future<int> totalSessoes() => _b.totalSessoes();
}
