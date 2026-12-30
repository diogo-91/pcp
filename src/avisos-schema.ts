/**
 * Eventos de prazo e de status. Quem dispara é o próprio banco (gatilhos): toda gravação que muda prazo_entrega ou
 * status_pcp vira uma linha em `pedido_evento`, venha da tela, da edição em lote, da fábrica, da Nomus ou da Programação
 * PCP. Assim nenhum caminho, nem um futuro, precisa lembrar de avisar. Gravar o mesmo valor de novo não gera evento.
 *
 * `pedido_aviso` é o que sai disso para o cliente: uma linha por mudança já assentada (ver avisos.ts).
 */
const ORIGEM = "CASE WHEN OLD.atualizado_manual_em IS NOT NEW.atualizado_manual_em THEN 'tela' ELSE 'automatico' END";
const AGORA = "strftime('%Y-%m-%dT%H:%M:%fZ', 'now')";

export const MIGRACAO_AVISOS = `
  -- 1 = já esteve na Programação PCP alguma vez (programado_pcp volta a vazio quando o pedido sai do calendário).
  ALTER TABLE pedidos ADD COLUMN ja_programado INTEGER NOT NULL DEFAULT 0;
  UPDATE pedidos SET ja_programado = 1 WHERE programado_pcp IS NOT NULL;

  CREATE TABLE pedido_aviso (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    nomus_id      INTEGER NOT NULL,
    numero        INTEGER NOT NULL,
    campo         TEXT NOT NULL,
    valor_antigo  TEXT,
    valor_novo    TEXT,
    alterado_em   TEXT NOT NULL,
    situacao      TEXT NOT NULL,
    motivo        TEXT,
    detalhe       TEXT,
    chave         TEXT NOT NULL,
    tentativa_em  TEXT,
    crm_mensagem  TEXT,
    criado_em     TEXT NOT NULL,
    atualizado_em TEXT NOT NULL
  );
  CREATE INDEX idx_pedido_aviso_pedido ON pedido_aviso (nomus_id, campo);
  CREATE INDEX idx_pedido_aviso_situacao ON pedido_aviso (situacao);

  CREATE TABLE pedido_evento (
    id                   INTEGER PRIMARY KEY AUTOINCREMENT,
    nomus_id             INTEGER NOT NULL,
    numero               INTEGER NOT NULL,
    campo                TEXT NOT NULL,
    valor_antigo         TEXT,
    valor_novo           TEXT,
    origem               TEXT NOT NULL,
    primeira_programacao INTEGER NOT NULL DEFAULT 0,
    em                   TEXT NOT NULL,
    aviso_id             INTEGER
  );
  CREATE INDEX idx_pedido_evento_pendente ON pedido_evento (nomus_id, campo) WHERE aviso_id IS NULL;
  CREATE INDEX idx_pedido_evento_em ON pedido_evento (campo, em);

  CREATE TABLE aviso_estado (
    chave TEXT PRIMARY KEY,
    valor TEXT NOT NULL
  );

  CREATE TRIGGER pedidos_prazo_alterado AFTER UPDATE OF prazo_entrega ON pedidos
  WHEN OLD.prazo_entrega IS NOT NEW.prazo_entrega
  BEGIN
    INSERT INTO pedido_evento (nomus_id, numero, campo, valor_antigo, valor_novo, origem, primeira_programacao, em)
    VALUES (NEW.nomus_id, NEW.numero, 'prazo', OLD.prazo_entrega, NEW.prazo_entrega, ${ORIGEM},
            OLD.ja_programado = 0 AND OLD.programado_pcp IS NULL AND NEW.programado_pcp IS NOT NULL, ${AGORA});
  END;

  CREATE TRIGGER pedidos_status_alterado AFTER UPDATE OF status_pcp ON pedidos
  WHEN OLD.status_pcp IS NOT NEW.status_pcp
  BEGIN
    INSERT INTO pedido_evento (nomus_id, numero, campo, valor_antigo, valor_novo, origem, em)
    VALUES (NEW.nomus_id, NEW.numero, 'status', OLD.status_pcp, NEW.status_pcp, ${ORIGEM}, ${AGORA});
  END;

  CREATE TRIGGER pedidos_ja_programado AFTER UPDATE OF programado_pcp ON pedidos
  WHEN NEW.programado_pcp IS NOT NULL AND NEW.ja_programado = 0
  BEGIN
    UPDATE pedidos SET ja_programado = 1 WHERE nomus_id = NEW.nomus_id;
  END;
`;
