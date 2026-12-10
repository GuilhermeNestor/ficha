import 'package:flutter/material.dart';

import 'ia_auto.dart';
import 'tela_ia.dart';
import 'visual.dart';

// Cartão da Home: avaliação semanal automática.
// Mostra "Ver avaliação" quando há uma pronta e até quando os dados do
// treino foram sincronizados com o servidor.

String _hora(int ms) {
  final d = DateTime.fromMillisecondsSinceEpoch(ms);
  String dois(int v) => v.toString().padLeft(2, '0');
  return '${dois(d.day)}/${dois(d.month)} ${dois(d.hour)}:${dois(d.minute)}';
}

String _dataIso(String? iso) {
  if (iso == null || iso == 'desconhecido') return 'sem treino registrado';
  final p = iso.split('-');
  return p.length == 3 ? '${p[2]}/${p[1]}' : iso;
}

String _proxima(String? iso) {
  final d = iso == null ? null : DateTime.tryParse(iso)?.toLocal();
  if (d == null) return 'no próximo domingo';
  const dias = ['segunda', 'terça', 'quarta', 'quinta', 'sexta', 'sábado', 'domingo'];
  String dois(int v) => v.toString().padLeft(2, '0');
  return '${dias[d.weekday - 1]}, ${dois(d.day)}/${dois(d.month)} às ${dois(d.hour)}:${dois(d.minute)}';
}

class CartaoAvaliacaoSemanal extends StatefulWidget {
  const CartaoAvaliacaoSemanal({super.key});

  @override
  State<CartaoAvaliacaoSemanal> createState() => _CartaoAvaliacaoSemanalState();
}

class _CartaoAvaliacaoSemanalState extends State<CartaoAvaliacaoSemanal> {
  Map<String, dynamic>? _status;

  @override
  void initState() {
    super.initState();
    _carregar();
  }

  Future<void> _carregar() async {
    try {
      final s = await ServicoAutomatico.statusHome();
      if (mounted) setState(() => _status = s);
    } catch (_) {
      // O cartão é só informativo.
    }
  }

  Future<void> _abrir(String id) async {
    await ServicoAutomatico.marcarVista(id);
    if (!mounted) return;
    await Navigator.of(context).push<void>(
      MaterialPageRoute(builder: (_) => TelaAvaliacaoIA(avaliacaoId: id)),
    );
    await _carregar();
  }

  @override
  Widget build(BuildContext context) {
    final s = _status;
    if (s == null || s['ligado'] != true) return const SizedBox.shrink();

    final id = s['avaliacaoId'] as String?;
    final nova = s['avaliacaoNova'] == true;
    final ultimoEnvio = s['ultimoEnvio'] as int?;
    final pendente = s['envioPendente'] == true;

    final String sync;
    if (pendente) {
      sync = 'Envio pendente: faltou conexão. Será enviado quando o app abrir '
          'com internet.';
    } else if (ultimoEnvio == null) {
      sync = 'Nenhum dado enviado ainda.';
    } else {
      sync = 'Dados sincronizados até o treino de '
          '${_dataIso(s['dadosAte'] as String?)} (enviado em ${_hora(ultimoEnvio)}).';
    }

    return Padding(
      padding: const EdgeInsets.only(bottom: 14),
      child: CartaoVisual(
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Row(
              children: [
                const Icon(Icons.auto_awesome, size: 20),
                const SizedBox(width: 8),
                const Expanded(
                  child: Text('Avaliação semanal',
                      style: TextStyle(fontWeight: FontWeight.bold)),
                ),
                if (nova)
                  Container(
                    padding:
                        const EdgeInsets.symmetric(horizontal: 8, vertical: 2),
                    decoration: BoxDecoration(
                      color: Theme.of(context).colorScheme.primary,
                      borderRadius: BorderRadius.circular(10),
                    ),
                    child: const Text('Nova',
                        style: TextStyle(fontSize: 12, color: Colors.black)),
                  ),
              ],
            ),
            const SizedBox(height: 8),
            if (id != null) ...[
              Text(
                'Pronta com dados até o treino de '
                '${_dataIso(s['avaliacaoDadosAte'] as String?)}. '
                'A IA só sugere: nada muda sem o seu toque.',
                style: const TextStyle(color: Colors.white70, fontSize: 13),
              ),
              const SizedBox(height: 10),
              FilledButton.icon(
                onPressed: () => _abrir(id),
                icon: const Icon(Icons.visibility_outlined),
                label: const Text('Ver avaliação'),
              ),
            ] else
              Text(
                'A primeira avaliação sai ${_proxima(s['proximaAnalise'] as String?)}, '
                'mesmo com o app fechado.',
                style: const TextStyle(color: Colors.white70, fontSize: 13),
              ),
            const SizedBox(height: 10),
            Text(sync,
                style: TextStyle(
                    color: pendente ? Colors.orangeAccent : Colors.white54,
                    fontSize: 12)),
          ],
        ),
      ),
    );
  }
}
