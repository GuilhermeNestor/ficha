import 'dart:async';
import 'dart:convert';

import 'banco.dart' show Banco;
import 'hash_canonico.dart' show sha256Hex;

import 'package:flutter/material.dart';

import 'ia_auto.dart';
import 'sincronia.dart';

const maxTextoChat = 8000;

/// Cliente do chat com paginação e acompanhamento por ID (testável com um [Transporte] falso).
class ClienteChat {
  ClienteChat(this.api);
  final Transporte api;

  static const porPagina = 50;

  /// Texto puro, no máximo 8000 caracteres, sem caracteres de controle (exceto quebra de linha).
  static String limpar(Object? t) {
    final x = '$t'.replaceAll(RegExp(r'[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]'), '');
    return x.length > maxTextoChat ? x.substring(0, maxTextoChat) : x;
  }

  Map<String, dynamic> _msg(Map m) => {
        'seq': m['seq'], 'id': '${m['id']}', 'papel': '${m['papel']}', 'texto': limpar(m['texto']),
        'estado': '${m['estado']}', 'criadoEm': m['criadoEm'],
      };

  Future<PaginaChat> _ler(String caminho) async {
    final r = await api.chamar('GET', caminho, null);
    if (r.status == 401 || r.status == 403) throw ErroAcesso();
    if (!r.ok || r.corpo is! Map) throw ErroRede('O servidor recusou o pedido (${r.status}).');
    final c = r.corpo as Map;
    return PaginaChat(
      mensagens: [for (final m in (c['mensagens'] as List? ?? const [])) if (m is Map) _msg(m)],
      maisAntigas: c['maisAntigas'] == true,
      maisNovas: c['maisNovas'] == true,
      proximoApos: c['proximoApos'] is int ? c['proximoApos'] as int : null,
      pendentes: [for (final x in (c['pendentes'] as List? ?? const [])) '$x'],
      agente: '${c['agente']}',
    );
  }

  /// Abre nas mensagens mais recentes.
  Future<PaginaChat> recentes({int limite = porPagina}) => _ler('/chat?limite=$limite');

  /// Carrega as mais antigas que [seq].
  Future<PaginaChat> antigas(int seq, {int limite = porPagina}) => _ler('/chat?antes=$seq&limite=$limite');

  /// Mensagens depois de [seq].
  Future<PaginaChat> novas(int seq, {int limite = 100}) => _ler('/chat?apos=$seq&limite=$limite');

  /// Acompanha UMA resposta pelo id até sair de "processando". 404 = o servidor não a conhece.
  Future<Map<String, dynamic>?> resposta(String id) async {
    final r = await api.chamar('GET', '/chat?id=$id', null);
    if (r.status == 404) return null;
    if (!r.ok || r.corpo is! Map) throw ErroRede('O servidor recusou o pedido (${r.status}).');
    final l = (r.corpo as Map)['mensagens'] as List?;
    return l == null || l.isEmpty ? null : _msg(l.first as Map);
  }

  /// Envia a mensagem (id gerado pelo app: reenviar o mesmo id nunca chama o agente duas vezes).
  /// Devolve o id da resposta a acompanhar.
  Future<String> enviar(String id, String texto) async {
    final r = await api.chamar('POST', '/chat', {'id': id, 'mensagem': texto});
    if (r.status == 401 || r.status == 403) throw ErroAcesso();
    if (r.status == 429) throw ErroRede('Muitas mensagens. Aguarde um pouco.');
    if (r.status == 422) throw ErroRede('Mensagem inválida (até 2000 caracteres).');
    if (!r.ok || r.corpo is! Map) throw ErroRede('O servidor recusou o pedido (${r.status}).');
    return '${(r.corpo as Map)['id']}';
  }
}

class PaginaChat {
  PaginaChat({
    required this.mensagens, required this.maisAntigas, required this.maisNovas, this.proximoApos,
    this.pendentes = const [], this.agente = 'demonstracao',
  });
  final List<Map<String, dynamic>> mensagens;
  final bool maisAntigas;
  final bool maisNovas;
  final int? proximoApos;
  final List<String> pendentes;
  final String agente;
}

// Conversa com o Personal (Hermes Agent) pela aba Personal.
//
// O celular só conversa com o SEU servidor. Ele repassa ao agente numa
// conversa ligada ao usuário. O agente lembra POR QUE vocês decidiram algo
// (o chat) e confere no histórico o que você realmente fez (os treinos).
// O texto digitado vai como está: nome, nascimento, observações de saúde e
// fotos nunca são anexados automaticamente.

class TelaChatPersonal extends StatefulWidget {
  const TelaChatPersonal({super.key});

  @override
  State<TelaChatPersonal> createState() => _TelaChatPersonalState();
}

class _TelaChatPersonalState extends State<TelaChatPersonal> {
  final _texto = TextEditingController();
  final _rolagem = ScrollController();
  List<Map<String, dynamic>> _mensagens = [];
  String _agente = 'demonstracao';
  String? _erro;
  bool _enviando = false;
  Timer? _timer;
  bool _atualizando = false;
  bool _maisAntigas = false;
  bool _carregandoAntigas = false;
  int _esperaMs = 1500; // acompanhamento da resposta pendente: recua até 8 s (sem polling agressivo)
  late final ClienteChat _chat = ClienteChat(ServicoAutomatico.transporte);

  @override
  void initState() {
    super.initState();
    _atualizar(primeira: true);
    _rolagem.addListener(() {
      if (_rolagem.hasClients && _rolagem.position.pixels <= 40) _carregarAntigas();
    });
  }

  /// Só enquanto há resposta pendente: consulta por id, cada vez um pouco mais devagar.
  void _agendarAcompanhamento() {
    _timer?.cancel();
    if (!_mensagens.any((m) => m['estado'] == 'processando')) {
      _esperaMs = 1500;
      return;
    }
    _timer = Timer(Duration(milliseconds: _esperaMs), () async {
      _esperaMs = (_esperaMs * 1.6).round().clamp(1500, 8000);
      await _acompanharPendentes();
      if (mounted) _agendarAcompanhamento();
    });
  }

  Future<void> _acompanharPendentes() async {
    try {
      for (final m in _mensagens.where((m) => m['estado'] == 'processando').toList()) {
        final nova = await _chat.resposta('${m['id']}');
        if (!mounted) return;
        if (nova == null) {
          setState(() { m['estado'] = 'falhou'; m['texto'] = 'O servidor não encontrou esta resposta.'; });
        } else if (nova['estado'] != 'processando') {
          setState(() { m..['estado'] = nova['estado']..['texto'] = nova['texto']; });
        }
      }
    } catch (_) {
      // sem conexão: tenta de novo no próximo ciclo
    }
  }

  Future<void> _carregarAntigas() async {
    if (_carregandoAntigas || !_maisAntigas || _mensagens.isEmpty) return;
    _carregandoAntigas = true;
    try {
      final antes = _mensagens.first['seq'] as int;
      final altura = _rolagem.hasClients ? _rolagem.position.maxScrollExtent : 0.0;
      final p = await _chat.antigas(antes);
      if (!mounted) return;
      setState(() {
        _mensagens = [...p.mensagens, ..._mensagens];
        _maisAntigas = p.maisAntigas;
      });
      WidgetsBinding.instance.addPostFrameCallback((_) {
        if (_rolagem.hasClients) _rolagem.jumpTo(_rolagem.position.maxScrollExtent - altura + 41);
      });
    } catch (_) {
      // tenta quando o usuário rolar de novo
    } finally {
      _carregandoAntigas = false;
    }
  }

  @override
  void dispose() {
    _timer?.cancel();
    _texto.dispose();
    _rolagem.dispose();
    super.dispose();
  }

  Future<void> _atualizar({bool primeira = false}) async {
    if (_atualizando) return;
    _atualizando = true;
    try {
      final PaginaChat p;
      if (primeira || _mensagens.isEmpty) {
        p = await _chat.recentes();
      } else {
        var cursor = _mensagens.last['seq'] as int;
        final recebidas = <Map<String, dynamic>>[];
        var lote = await _chat.novas(cursor);
        while (true) {
          recebidas.addAll(lote.mensagens);
          if (!lote.maisNovas) break;
          final proximo = lote.proximoApos;
          if (proximo == null || proximo <= cursor) throw ErroRede('Página de chat inválida.');
          cursor = proximo;
          lote = await _chat.novas(cursor);
          if (!mounted) return;
        }
        p = PaginaChat(mensagens: recebidas, maisAntigas: _maisAntigas, maisNovas: false, agente: lote.agente);
      }
      if (!mounted) return;
      setState(() {
        if (primeira || _mensagens.isEmpty) {
          _mensagens = p.mensagens;
          _maisAntigas = p.maisAntigas;
        } else {
          final ids = {for (final m in _mensagens) m['id']};
          _mensagens = [..._mensagens, for (final m in p.mensagens) if (!ids.contains(m['id'])) m];
        }
        _agente = p.agente;
        _erro = null;
      });
      _agendarAcompanhamento();
      WidgetsBinding.instance.addPostFrameCallback((_) {
        if (_rolagem.hasClients && primeira) _rolagem.jumpTo(_rolagem.position.maxScrollExtent);
      });
    } catch (e) {
      if (mounted) setState(() => _erro = e.toString().replaceFirst('Exception: ', ''));
    } finally {
      _atualizando = false;
    }
  }

  String _novoId() =>
      'msg_${DateTime.now().microsecondsSinceEpoch.toRadixString(36)}';

  Future<void> _enviar() async {
    final t = _texto.text.trim();
    if (t.length < 2 || _enviando) return;
    setState(() {
      _enviando = true;
      _erro = null;
    });
    try {
      // Garante que o servidor já viu os treinos mais recentes antes de responder.
      await ServicoAutomatico.sincronizar(forcar: true);
      final ate = await ServicoAutomatico.dadosDesatualizadosAte();
      final banco = Banco.instancia;
      final servidor = await banco.ajuste('ia_url');
      final chave = 'chat_envio_${sha256Hex(utf8.encode(jsonEncode([servidor, t])))}';
      final id = await banco.ajuste(chave) ?? _novoId();
      await banco.definirAjuste(chave, id);
      await _chat.enviar(id, t);
      await banco.definirAjuste(chave, null);
      if (!mounted) return;
      _texto.clear();
      await _atualizar();
      if (_rolagem.hasClients) {
        WidgetsBinding.instance.addPostFrameCallback((_) => _rolagem.jumpTo(_rolagem.position.maxScrollExtent));
      }
      if (ate != null && mounted) {
        setState(() => _erro =
            'Não consegui enviar seus treinos mais recentes. O Personal '
            'tem dados até $ate; a resposta pode não considerar o último treino.');
      }
    } catch (e) {
      if (mounted) setState(() => _erro = e.toString().replaceFirst('Exception: ', ''));
    } finally {
      if (mounted) setState(() => _enviando = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      appBar: AppBar(title: const Text('Conversar com o Personal')),
      body: Column(
        children: [
          if (_agente == 'demonstracao')
            Container(
              width: double.infinity,
              color: Colors.amber.withOpacity(0.15),
              padding: const EdgeInsets.all(10),
              child: const Text(
                'Agente não conectado ao servidor: as respostas são uma '
                'demonstração, não uma análise de verdade.',
                style: TextStyle(color: Colors.amber, fontSize: 12),
              ),
            ),
          Expanded(
            child: _mensagens.isEmpty
                ? const Center(
                    child: Padding(
                      padding: EdgeInsets.all(24),
                      child: Text(
                        'Pergunte, por exemplo: "como meu supino evoluiu '
                        'desde o início?" ou "a troca por halteres funcionou?"',
                        textAlign: TextAlign.center,
                        style: TextStyle(color: Colors.white70),
                      ),
                    ),
                  )
                : ListView(
                    controller: _rolagem,
                    padding: const EdgeInsets.all(12),
                    children: [for (final m in _mensagens) _Balao(m)],
                  ),
          ),
          if (_erro != null)
            Padding(
              padding: const EdgeInsets.symmetric(horizontal: 12),
              child: Text(_erro!, style: const TextStyle(color: Colors.redAccent)),
            ),
          const Padding(
            padding: EdgeInsets.fromLTRB(12, 4, 12, 0),
            child: Text(
              'O que você digitar é enviado ao agente. Perfil, observações de '
              'saúde e fotos não vão junto.',
              style: TextStyle(color: Colors.white38, fontSize: 11),
            ),
          ),
          SafeArea(
            child: Padding(
              padding: const EdgeInsets.all(8),
              child: Row(
                children: [
                  Expanded(
                    child: TextField(
                      controller: _texto,
                      minLines: 1,
                      maxLines: 4,
                      maxLength: 2000,
                      decoration: const InputDecoration(
                          hintText: 'Pergunte ao Personal', counterText: ''),
                    ),
                  ),
                  IconButton(
                    onPressed: _enviando ? null : _enviar,
                    icon: _enviando
                        ? const SizedBox(
                            width: 18,
                            height: 18,
                            child: CircularProgressIndicator(strokeWidth: 2))
                        : const Icon(Icons.send),
                  ),
                ],
              ),
            ),
          ),
        ],
      ),
    );
  }
}

class _Balao extends StatelessWidget {
  const _Balao(this.m);
  final Map<String, dynamic> m;

  @override
  Widget build(BuildContext context) {
    final meu = m['papel'] == 'usuario';
    final estado = '${m['estado']}';
    final texto = estado == 'processando' ? 'Pensando…' : ClienteChat.limpar(m['texto']);
    return Align(
      alignment: meu ? Alignment.centerRight : Alignment.centerLeft,
      child: Container(
        margin: const EdgeInsets.symmetric(vertical: 4),
        padding: const EdgeInsets.all(10),
        constraints:
            BoxConstraints(maxWidth: MediaQuery.of(context).size.width * 0.82),
        decoration: BoxDecoration(
          color: meu ? Colors.blueGrey.shade700 : Colors.white10,
          borderRadius: BorderRadius.circular(12),
        ),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Text(texto, style: TextStyle(color: estado == 'falhou' ? Colors.redAccent : Colors.white)),
            if (estado == 'demonstracao')
              const Text('demonstração',
                  style: TextStyle(color: Colors.amber, fontSize: 10)),
          ],
        ),
      ),
    );
  }
}
