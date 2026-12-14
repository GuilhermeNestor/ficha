import 'dart:async';

import 'package:flutter/material.dart';

import 'ia_auto.dart';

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

  @override
  void initState() {
    super.initState();
    _atualizar();
    _timer = Timer.periodic(const Duration(seconds: 3), (_) {
      if (_mensagens.any((m) => m['estado'] == 'processando')) _atualizar();
    });
  }

  @override
  void dispose() {
    _timer?.cancel();
    _texto.dispose();
    _rolagem.dispose();
    super.dispose();
  }

  Future<void> _atualizar() async {
    if (_atualizando) return;
    _atualizando = true;
    try {
      final r = await ServicoAutomatico.chamar('GET', '/chat', null);
      if (!mounted || r is! Map) return;
      setState(() {
        _mensagens = [
          for (final m in (r['mensagens'] as List? ?? const []))
            if (m is Map) Map<String, dynamic>.from(m),
        ];
        _agente = '${r['agente']}';
        _erro = null;
      });
      WidgetsBinding.instance.addPostFrameCallback((_) {
        if (_rolagem.hasClients) {
          _rolagem.jumpTo(_rolagem.position.maxScrollExtent);
        }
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
      await ServicoAutomatico.chamar('POST', '/chat', {'id': _novoId(), 'mensagem': t});
      _texto.clear();
      await _atualizar();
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
    final texto = estado == 'processando' ? 'Pensando…' : '${m['texto']}';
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
