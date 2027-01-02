import type { IHttpServer } from "adminforth";
import { Filters, Sorts } from "adminforth";
import { randomUUID } from "crypto";
import { z } from "zod";
import { AGENT_SYSTEM_TURN_PROMPT, cutSessionTitle, isSessionOwner } from "../../persistence/sessionStore.js";
import { getRequestOrigin } from "./requestOrigin.js";
import type { SessionEndpointsContext } from "./context.js";
import type { TurnAttachment } from "../../domain/turnTypes.js";

const addSystemMessageBodySchema = z.object({
  sessionId: z.string(),
  systemMessage: z.string(),
}).strict();

const appendSteerBodySchema = z.object({
  sessionId: z.string(),
  message: z.string().min(1),
}).strict();

const getSessionsBodySchema = z.object({
  limit: z.number().int().min(1).max(100).optional(),
}).strict();

const sessionIdBodySchema = z.object({
  sessionId: z.string(),
}).strict();

const createSessionBodySchema = z.object({
  triggerMessage: z.string().optional(),
}).strict();

const renameSessionBodySchema = z.object({
  sessionId: z.string(),
  title: z.string().trim().min(1).max(100),
}).strict();

export function setupSessionEndpoints(ctx: SessionEndpointsContext, server: IHttpServer) {
  server.endpoint({
    method: 'POST',
    path: `/agent/get-sessions`,
    agent: {
      hiddenFromAgents: true,
    },
    request_schema: getSessionsBodySchema,
    handler: async ({body, adminUser, response }) => {
      const data = body as z.infer<typeof getSessionsBodySchema>;
      const userId = String(adminUser!.pk);
      const limit = data.limit ?? 20;
      const sessions = await ctx.adminforth.resource(ctx.options.sessionResource.resourceId).list(
        [Filters.OR(Filters.EQ(ctx.options.sessionResource.askerIdField, userId), Filters.EQ(ctx.options.sessionResource.askerIdField, adminUser!.pk))], limit, undefined, [Sorts.DESC(ctx.options.sessionResource.createdAtField)]
      );
      return {
        sessions: sessions.map((session) => ({
          sessionId: session[ctx.options.sessionResource.idField],
          title: session[ctx.options.sessionResource.titleField],
          timestamp: session[ctx.options.sessionResource.createdAtField],
        })),
      };
    }
  });

  server.endpoint({
    method: 'POST',
    path: `/agent/get-session-info`,
    agent: {
      hiddenFromAgents: true,
    },
    request_schema: sessionIdBodySchema,
    handler: async ({body, headers, adminUser, response }) => {
      const data = body as z.infer<typeof sessionIdBodySchema>;
      const sessionId = data.sessionId;
      const session = await ctx.adminforth.resource(ctx.options.sessionResource.resourceId).get(
        [Filters.EQ(ctx.options.sessionResource.idField, sessionId)]
      );
      if (!session) {
        response.setStatus(404);
        return {
          error: 'Session not found'
        };
      }
      if (!isSessionOwner(session[ctx.options.sessionResource.askerIdField], adminUser!)) {
        response.setStatus(403);
        return {
          error: 'Unauthorized'
        };
      }
      const [turns, pendingApprovals, continueOffered] = await Promise.all([
        ctx.getSessionTurns(sessionId),
        // The approval prompt lives only in the browser, so a reload has to rebuild it
        // from the agent's persisted state — otherwise the user cannot answer it.
        ctx.getPendingApprovals(sessionId, adminUser!, getRequestOrigin(headers)),
        // the chat must load also when the checkpoint store fails
        ctx.isContinueOffered(sessionId).catch(() => false),
      ]);
      return {
        session: {
          sessionId,
          title: session[ctx.options.sessionResource.titleField],
          timestamp: session[ctx.options.sessionResource.createdAtField],
          pendingApprovals,
          continueOffered,
          messages: turns.flatMap(turn => {
            const messages: Array<{
              text: string;
              role: 'user' | 'assistant' | 'system';
              turnId: string;
              attachments?: TurnAttachment[];
            }> = [];
            if (turn.prompt === AGENT_SYSTEM_TURN_PROMPT) {
              messages.push({
                text: turn.response,
                role: 'system',
                turnId: turn.id,
              });
              return messages;
            }
            if (turn.prompt || turn.attachments.length > 0) {
              messages.push({
                text: turn.prompt,
                role: 'user',
                turnId: turn.id,
                attachments: turn.attachments,
              });
            }
            if (turn.response && turn.response !== "not_finished") {
              messages.push({
                text: turn.response,
                role: 'assistant',
                turnId: turn.id,
              });
            }
            return messages;
          }),
        },
      };
    }
  });

  server.endpoint({
    method: 'POST',
    path: `/agent/create-session`,
    agent: {
      hiddenFromAgents: true,
    },
    request_schema: createSessionBodySchema,
    handler: async ({body, adminUser, response }) => {
      const data = body as z.infer<typeof createSessionBodySchema>;
      const triggerMessage = data.triggerMessage;
      const userId = String(adminUser!.pk);
      const title = cutSessionTitle(triggerMessage ?? '') || "New Session";
      const newSession = {
        [ctx.options.sessionResource.idField]: randomUUID(),
        [ctx.options.sessionResource.titleField]: title,
        [ctx.options.sessionResource.askerIdField]: userId,
      };
      const { createdRecord } = await ctx.adminforth.resource(ctx.options.sessionResource.resourceId).create(newSession);
      return {
        sessionId: createdRecord[ctx.options.sessionResource.idField],
        title: createdRecord[ctx.options.sessionResource.titleField],
        timestamp: createdRecord[ctx.options.sessionResource.createdAtField],
        messages: []
      };
    }
  });

  server.endpoint({
    method: 'POST',
    path: `/agent/delete-session`,
    agent: {
      hiddenFromAgents: true,
    },
    request_schema: sessionIdBodySchema,
    handler: async ({body, adminUser, response }) => {
      const data = body as z.infer<typeof sessionIdBodySchema>;
      const sessionId = data.sessionId;
      const session = await ctx.adminforth.resource(ctx.options.sessionResource.resourceId).get(
        [Filters.EQ(ctx.options.sessionResource.idField, sessionId)]
      );
      if (!session) {
        response.setStatus(404);
        return {
          error: 'Session not found'
        };
      }
      if (!isSessionOwner(session[ctx.options.sessionResource.askerIdField], adminUser!)) {
        response.setStatus(403);
        return {
          error: 'Unauthorized'
        };
      }
      await ctx.deleteSession(sessionId);
      return {
        ok: true
      };
    }
  });

  server.endpoint({
    method: 'POST',
    path: `/agent/rename-session`,
    agent: {
      hiddenFromAgents: true,
    },
    request_schema: renameSessionBodySchema,
    handler: async ({ body, adminUser, response }) => {
      const data = body as z.infer<typeof renameSessionBodySchema>;
      const session = await ctx.adminforth.resource(ctx.options.sessionResource.resourceId).get(
        [Filters.EQ(ctx.options.sessionResource.idField, data.sessionId)]
      );
      if (!session) {
        response.setStatus(404);
        return {
          error: 'Session not found'
        };
      }
      if (!isSessionOwner(session[ctx.options.sessionResource.askerIdField], adminUser!)) {
        response.setStatus(403);
        return {
          error: 'Unauthorized'
        };
      }
      const title = data.title.trim();
      if (!title) {
        response.setStatus(400);
        return {
          error: 'Title must not be empty'
        };
      }
      await ctx.adminforth.resource(ctx.options.sessionResource.resourceId).update(data.sessionId, {
        [ctx.options.sessionResource.titleField]: title,
      });
      return {
        title,
      };
    }
  });

  server.endpoint({
    method: 'POST',
    path: `/agent/add-system-message-to-turns`,
    agent: {
      hiddenFromAgents: true,
    },
    request_schema: addSystemMessageBodySchema,
    handler: async ({body, adminUser, response }) => {
      const data = body as z.infer<typeof addSystemMessageBodySchema>;
      const session = await ctx.adminforth.resource(ctx.options.sessionResource.resourceId).get(
        [Filters.EQ(ctx.options.sessionResource.idField, data.sessionId)]
      );
      if (!session) {
        response.setStatus(404, 'Session not found');
        return {
          error: 'Session not found'
        };
      }
      if (!isSessionOwner(session[ctx.options.sessionResource.askerIdField], adminUser!)) {
        response.setStatus(403, 'Unauthorized');
        return {
          error: 'Unauthorized'
        };
      }
      await ctx.createSystemTurn(data.sessionId, data.systemMessage);
      return {
        ok: true
      }
    }
  })

  server.endpoint({
    method: 'POST',
    path: `/agent/append-steer-to-turn`,
    agent: {
      hiddenFromAgents: true,
    },
    request_schema: appendSteerBodySchema,
    handler: async ({ body, adminUser, response }) => {
      const data = body as z.infer<typeof appendSteerBodySchema>;
      const session = await ctx.adminforth.resource(ctx.options.sessionResource.resourceId).get(
        [Filters.EQ(ctx.options.sessionResource.idField, data.sessionId)]
      );
      if (!session) {
        response.setStatus(404, 'Session not found');
        return {
          error: 'Session not found'
        };
      }
      if (!isSessionOwner(session[ctx.options.sessionResource.askerIdField], adminUser!)) {
        response.setStatus(403, 'Unauthorized');
        return {
          error: 'Unauthorized'
        };
      }
      if (!await ctx.appendSteerToCurrentTurn(data.sessionId, data.message)) {
        response.setStatus(409);
        return {
          error: 'This message cannot be added to the turn'
        };
      }
      return {
        ok: true
      }
    }
  })
}
