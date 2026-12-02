import { Router } from "express";
import { requireSession } from "../auth.js";
import { config } from "../config.js";
import { mintSecEventJwt } from "../jwts.js";
import { createGrantBody, parseBody } from "../schemas.js";
import { grants, listGrantsForUser, upsertGrant } from "../store.js";

export const grantsRouter = Router();

grantsRouter.post("/grants", requireSession, (req, res) => {
  const parsed = parseBody(createGrantBody, req.body);
  if (!parsed.ok) {
    res.status(400).json({ error: "invalid_request", message: parsed.message });
    return;
  }
  /*
   * The SET destination comes from the provider's own registry, never from
   * the caller. Before, events_uri was any URL the caller sent: the provider
   * POSTed signed SETs wherever it was told (SSRF), and a destination that
   * answered 2xx made the grant look revoked while the service never heard.
   */
  const service = config.knownServices.find(
    (s) => s.origin === new URL(parsed.value.audience).origin,
  );
  if (!service) {
    res.status(400).json({
      error: "invalid_request",
      message: "audience is not a service this provider federates with.",
    });
    return;
  }
  if (parsed.value.events_uri && parsed.value.events_uri !== service.eventsEndpoint) {
    res.status(400).json({
      error: "invalid_request",
      message: `events_uri must be the service's events_endpoint (${service.eventsEndpoint}).`,
    });
    return;
  }

  const grant = upsertGrant({
    userId: req.user!.id,
    audience: parsed.value.audience,
    mode: parsed.value.mode,
    eventsUri: service.eventsEndpoint,
  });
  res.status(201).json(grant);
});

grantsRouter.get("/grants", requireSession, (req, res) => {
  res.json({ grants: listGrantsForUser(req.user!.id) });
});

grantsRouter.delete("/grants/:id", requireSession, async (req, res) => {
  const id = req.params.id ?? "";
  const grant = grants.get(id);

  if (!grant || grant.user_id !== req.user!.id) {
    res.status(404).json({ error: "not_found", message: "Grant not found." });
    return;
  }

  if (grant.events_uri) {
    let resp: Response;
    try {
      const setJwt = await mintSecEventJwt({
        user: req.user!,
        audience: grant.audience,
      });
      resp = await fetch(grant.events_uri, {
        method: "POST",
        headers: { "content-type": "application/secevent+jwt" },
        body: setJwt,
        /* A redirect is not delivery. */
        redirect: "manual",
      });
    } catch (err) {
      console.warn("[revocation] outbound call failed:", err);
      res.status(500).json({
        error: "revocation_failed",
        message: `Failed to reach ${grant.events_uri}. Grant retained.`,
      });
      return;
    }
    /*
     * RFC 8935 §2.4: success is 202 Accepted. Treat anything else as a
     * delivery failure and keep the grant on file so the user can retry.
     */
    if (resp.status !== 202) {
      console.warn(
        `[revocation] ${grant.events_uri} responded ${resp.status}; grant retained`,
      );
      res.status(500).json({
        error: "revocation_failed",
        message: `${grant.events_uri} responded ${resp.status}. Grant retained.`,
      });
      return;
    }
  }

  grants.delete(grant.id);
  res.status(204).end();
});
