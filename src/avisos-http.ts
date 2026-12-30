import type { FastifyInstance } from "fastify";
import type { AvisosService } from "./avisos";

/** Tela "Avisos ao cliente". Fica atrás do código de acesso, como o resto da API. */
export function registrarAvisos(app: FastifyInstance, avisos: AvisosService): void {
  app.get("/api/avisos", async () => ({ envio: avisos.status(), avisos: avisos.listar() }));

  const decidir = (caminho: string, acao: (ids: number[]) => number) =>
    app.post(caminho, async (request, reply) => {
      const ids = (request.body as { ids?: unknown } | null)?.ids;
      if (!Array.isArray(ids) || ids.length === 0 || ids.length > 1000 || !ids.every((v) => Number.isInteger(v) && v > 0)) {
        return reply.code(400).send({ erro: "Informe de 1 a 1000 avisos." });
      }
      return { alterados: acao([...new Set(ids as number[])]) };
    });

  decidir("/api/avisos/liberar", (ids) => avisos.liberar(ids));
  decidir("/api/avisos/nao-enviar", (ids) => avisos.naoEnviar(ids));
}
