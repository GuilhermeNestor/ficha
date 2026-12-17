import 'banco.dart';
import 'ia_api.dart';
import 'ia_nucleo.dart';
import 'repositorio_banco.dart';
import 'sincronia.dart';
import 'transporte_http.dart' as http_;
import 'transporte_http.dart' show TransporteHttp;

// Personal IA automático.
//
// Fluxo: o app envia ao servidor o histórico por treino (sem nome,
// nascimento, saúde, fotos ou sensor), só o que mudou. Uma vez por semana
// o servidor calcula os números e analisa sozinho, guarda o resultado numa caixa
// de entrada e avisa por Telegram. O app busca a caixa ao abrir e mostra
// os cards Aceitar/Ignorar. A IA só sugere: a ficha só muda no seu toque.

class ServicoAutomatico {
  ServicoAutomatico._();

  static const _intervaloEnvio = Duration(minutes: 20);
  static const _intervaloCaixa = Duration(minutes: 10);
  static DateTime? _ultimoEnvio;
  static DateTime? _ultimaCaixa;
  static bool _ocupado = false;

  /// "https://api.exemplo.com/avaliar" -> "https://api.exemplo.com".
  static String? baseDaUrl(String url) => http_.baseDaUrl(url);

  /// Hermes configurado (provedor http com URL válida). Basta isso para
  /// enviar o histórico e conversar: o chat precisa dos treinos mesmo com a
  /// revisão semanal desligada.
  static Future<bool> conectado() async {
    final b = Banco.instancia;
    if ((await b.ajuste('ia_provedor')) != 'http') return false;
    final url = await b.ajuste('ia_url');
    return url != null && baseDaUrl(url) != null;
  }

  /// Revisão semanal automática ligada (escolha explícita do usuário).
  static Future<bool> ativo() async {
    if (!await conectado()) return false;
    return (await Banco.instancia.ajuste('ia_auto')) == '1';
  }

  /// Até que dia o servidor tem os treinos, ou null se tudo foi enviado.
  /// O chat usa para avisar que a resposta pode estar desatualizada.
  static Future<String?> dadosDesatualizadosAte() async {
    final b = Banco.instancia;
    if ((await b.ajuste('ia_auto_pendente')) != '1') return null;
    return await b.ajuste('ia_auto_dados_ate') ?? 'nenhum treino enviado';
  }

  /// Marca que há dados novos a enviar. Fica salvo no SQLite: se o app
  /// fechar ou faltar internet, o envio continua pendente na próxima abertura.
  static Future<void> marcarPendente() =>
      Banco.instancia.definirAjuste('ia_auto_pendente', '1');

  /// Transporte e repositório podem ser trocados (testes e o serviço de conectividade).
  static Transporte transporte = TransporteHttp();
  static RepositorioSync repositorio = RepositorioBanco();
  static Sincronizador get _motor => Sincronizador(api: transporte, repo: repositorio);

  /// Último resultado (a tela de ajustes mostra rejeitados/conflitos).
  static ResultadoSync? ultimoResultado;

  /// Para a conectividade: igual a [sincronizar], mas deixa o [ErroRede] subir (o estado da conexão depende dele).
  /// Devolve true se não sobrou nada pendente.
  static Future<bool> sincronizarOuLancar() async {
    final r = await _motor.sincronizarHistorico(forcar: true);
    ultimoResultado = r;
    if (r.tudoConfirmado) _ultimoEnvio = DateTime.now();
    return r.tudoConfirmado;
  }

  /// GET /status (nunca chama o modelo).
  static Future<StatusServidor> consultarStatus() => _motor.status();

  /// Quantos itens o app ainda não conseguiu confirmar no servidor (conflitos abertos + envio pendente).
  static Future<int> pendencias() async {
    final b = Banco.instancia;
    var n = (await b.conflitosAbertos()).length;
    if ((await b.ajuste('ia_auto_pendente')) == '1') n += 1;
    if ((await b.ajuste('ia_config_pendente')) == '1') n += 1;
    return n;
  }

  /// Envia ao servidor só o que mudou (ver [Sincronizador]). Confirmação por registro; conflito de ficha
  /// nunca sobrescreve; reconcilia servidor novo/restaurado. Nunca lança: o app não depende disso.
  /// Devolve true se enviou algo.
  static Future<bool> sincronizar({bool forcar = false}) async {
    try {
      if (!await conectado()) return false;
      final b = Banco.instancia;
      final pendente = (await b.ajuste('ia_auto_pendente')) == '1';
      final agora = DateTime.now();
      if (!forcar && !pendente && _ultimoEnvio != null && agora.difference(_ultimoEnvio!) < _intervaloEnvio) {
        return false;
      }
      try {
        final r = await _motor.sincronizarHistorico(forcar: forcar);
        ultimoResultado = r;
        if (r.tudoConfirmado) _ultimoEnvio = agora;
        return r.enviou;
      } on ErroRede {
        await b.definirAjuste('ia_auto_pendente', '1'); // continua de onde parou
        return false;
      }
    } catch (_) {
      return false;
    }
  }

  /// O que a Home mostra: próxima análise, até quando os dados foram
  /// sincronizados e a última avaliação semanal pronta.
  static Future<Json> statusHome() async {
    final b = Banco.instancia;
    final ligado = await ativo();
    final ultimoEnvio = int.tryParse(await b.ajuste('ia_auto_ultimo_envio') ?? '');
    Json? ultima;
    for (final a in await b.listarAvaliacoes()) {
      if (a['tipo'] == tipoSemanal && a['estado'] == 'concluida') {
        ultima = a;
        break;
      }
    }
    final visto = await b.ajuste('ia_auto_visto');
    return {
      'ligado': ligado,
      'envioPendente': (await b.ajuste('ia_auto_pendente')) == '1',
      'ultimoEnvio': ultimoEnvio,
      'dadosAte': await b.ajuste('ia_auto_dados_ate'),
      'proximaAnalise': await b.ajuste('ia_auto_proxima'),
      'avaliacaoId': ultima?['id'],
      'avaliacaoCriada': ultima?['criado'],
      'avaliacaoDadosAte': ultima == null
          ? null
          : (ultima['pedido'] as Map)['ultimoTreino'],
      'avaliacaoNova': ultima != null && ultima['id'] != visto,
    };
  }

  /// Registra que o usuário abriu a avaliação (some o selo "nova").
  static Future<void> marcarVista(String avaliacaoId) =>
      Banco.instancia.definirAjuste('ia_auto_visto', avaliacaoId);

  /// Busca análises prontas e cria as avaliações no banco. Devolve quantas
  /// são novas. Nunca lança.
  static Future<int> buscarCaixa({bool forcar = false}) async {
    try {
      if (!await conectado()) return 0;
      final agora = DateTime.now();
      if (!forcar &&
          _ultimaCaixa != null &&
          agora.difference(_ultimaCaixa!) < _intervaloCaixa) {
        return 0;
      }
      _ultimaCaixa = agora;
      final r = await chamar('GET', '/caixa', null);
      final itens = (r is Map ? r['itens'] : null) as List? ?? const [];
      final lidos = <String>[];
      var novos = 0;
      for (final bruto in itens) {
        if (bruto is! Map) continue;
        final id = bruto['id'];
        if (id is! String) continue;
        try {
          if (await importarItem(Json.from(bruto))) novos++;
          lidos.add(id); // só marca lido o que entrou (ou já existia)
        } catch (_) {
          // Item inválido fica na caixa; não trava os demais.
        }
      }
      if (lidos.isNotEmpty) {
        try {
          await chamar('POST', '/caixa/lido', {'ids': lidos});
        } catch (_) {
          // Sem problema: importar de novo é idempotente.
        }
      }
      return novos;
    } catch (_) {
      return 0;
    }
  }

  /// Transforma um item da caixa em avaliação concluída com sugestões.
  /// Valida a resposta contra o pedido (mesma barreira do botão). Importar
  /// duas vezes não duplica. Devolve true se criou agora.
  static Future<bool> importarItem(Json item) async {
    final b = Banco.instancia;
    final id = item['id'] as String;
    final existente = await b.obterAvaliacao(id);
    if (existente != null && existente['estado'] == 'concluida') return false;

    final pedido = Json.from(item['pedido'] as Map);
    if (pedido['avaliacaoId'] != id) {
      throw ErroIA('Item da caixa com id diferente do pedido.');
    }
    final valida = ValidacaoIA.validarResposta(item['resposta'], pedido);
    // Avaliação gerada em modo demonstração do servidor: sempre marcada (nunca parece IA real).
    if (item['simulada'] == true) {
      valida['demonstracao'] = true;
      valida['simulada'] = true;
    }
    // Dados do app atrasados quando o relatório foi gerado: o card avisa.
    if (item['aviso'] is String) valida['avisoDados'] = item['aviso'];
    if (item['ultimoTreinoSincronizado'] is String) valida['ultimoTreinoSincronizado'] = item['ultimoTreinoSincronizado'];
    final tipo = pedido['tipo'] as String;
    final fichaId = (pedido['fichaEmAnalise'] as Map?)?['id'] as String?;
    return b.importarAvaliacaoConcluida(
      id: id,
      tipo: tipo,
      fichaId: fichaId,
      pedido: pedido,
      resposta: valida,
    );
  }

  /// Pede ao servidor uma análise agora (teste). O resultado chega pela caixa.
  static Future<void> analisarAgora() async {
    if (!await conectado()) throw ErroIA('Configure o Hermes (URL do servidor) primeiro.');
    if (await Banco.instancia.ajuste('ia_consent_historico') != '1') {
      throw ErroIA('Autorize o histórico e salve os ajustes antes de analisar.');
    }
    if (!await sincronizarConfig() || !await sincronizarOuLancar()) {
      throw ErroIA('Conclua a sincronização antes de analisar.');
    }
    await chamar('POST', '/automatico/rodar-agora', null); // rota sem corpo (o servidor recusa corpo)
  }

  /// Estado para a tela de ajustes: próxima análise e último envio.
  static Future<Json> estado() async {
    final b = Banco.instancia;
    final ultimo = int.tryParse(await b.ajuste('ia_auto_ultimo_envio') ?? '');
    return {'ultimoEnvio': ultimo, 'proximaAnalise': await b.ajuste('ia_auto_proxima')};
  }

  /// Mantém o servidor igual às escolhas do celular (revisão semanal + consentimentos), com revisão
  /// (`baseRevisao`): se o servidor já tem outra, ele vence e o app adota a efetiva. Nunca lança.
  static Future<bool> sincronizarConfig({bool forcar = false}) async {
    try {
      final b = Banco.instancia;
      if ((await b.ajuste('ia_provedor')) != 'http') return false;
      final url = await b.ajuste('ia_url');
      if (url == null || baseDaUrl(url) == null) return false;
      if ((await b.ajuste('ia_revisao_servidor')) != url) {
        await b.definirAjuste('ia_config_pendente', '1'); // servidor novo: confirma tudo de novo
        await b.definirAjuste('ia_config_revisao', null);
      }
      final ok = await _motor.sincronizarConfig(forcarEnvio: forcar);
      if (ok || await b.ajuste('ia_config_revisao') != null) {
        await b.definirAjuste('ia_revisao_servidor', url);
      }
      return ok;
    } catch (_) {
      return false;
    }
  }

  /// O usuário mudou revisão semanal/consentimentos: vai ao servidor na próxima chance.
  static Future<void> marcarConfigPendente() => _motor.marcarConfigPendente();

  /// Rotina chamada ao abrir/voltar ao app. Devolve quantas análises novas.
  static Future<int> ciclo() async {
    if (_ocupado) return 0;
    _ocupado = true;
    try {
      await sincronizarConfig();
      final novas = await buscarCaixa();
      await sincronizar();
      return novas;
    } finally {
      _ocupado = false;
    }
  }

  /// Chamada autenticada ao servidor do usuário (chat da aba Personal): devolve o corpo ou lança [ErroIA].
  static Future<dynamic> chamar(String metodo, String caminho, Object? corpo) async {
    final r = await chamarApi(metodo, caminho, corpo);
    if (r.status == 401 || r.status == 403) throw ErroIA('Acesso negado pelo servidor. Confira o token.');
    if (r.status == 429) throw ErroIA('Aguarde um pouco antes de pedir de novo.');
    if (r.status >= 300) throw ErroIA('O servidor recusou o pedido (${r.status}).');
    return r.corpo;
  }

  /// Igual a [chamar], mas devolve também o status (o chat trata 404/422).
  static Future<RespostaApi> chamarApi(String metodo, String caminho, Object? corpo) async {
    try {
      return await transporte.chamar(metodo, caminho, corpo);
    } on ErroRede catch (e) {
      throw ErroIA(e.mensagem);
    }
  }
}
