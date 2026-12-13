import { Router } from "express";
import { z } from "zod";
import { notFound } from "../db/helpers.js";
import { present, prisma } from "../db/prisma.js";
import { HttpError } from "../lib/httpError.js";
import { offset, pageMeta, pageSchema } from "../lib/paging.js";
import { asyncHandler } from "../middleware/async.js";
import { requireAuth, requirePerm } from "../middleware/auth.js";
import { validate } from "../middleware/validate.js";

const router = Router();
const statuses = ["aberta", "em_atendimento", "encaminhada", "resolvida"];

router.use(requireAuth, requirePerm("modulo.emergencias"));

async function addEvent(tx, { emergencyId, actorId, type, description, occurredAt, metadata }) {
  return tx.emergency_events.create({
    data: {
      emergency_id: emergencyId,
      actor_id: actorId,
      type,
      description,
      occurred_at: occurredAt ?? new Date(),
      metadata: metadata ?? undefined,
    },
  });
}

router.get(
  "/",
  validate(pageSchema.extend({
    status: z.enum(statuses).optional(),
    severity: z.enum(["critica", "alta", "moderada"]).optional(),
  }), "query"),
  asyncHandler(async (req, res) => {
    const where = {
      ...(req.query.status ? { status: req.query.status } : {}),
      ...(req.query.severity ? { severity: req.query.severity } : {}),
    };
    const [total, rows] = await Promise.all([
      prisma.emergencies.count({ where }),
      prisma.emergencies.findMany({
        where,
        include: {
          patients: { select: { id: true, name: true } },
          users_triggered_by: { select: { id: true, name: true } },
          users_responsible: { select: { id: true, name: true } },
        },
        orderBy: [{ triggered_at: "desc" }, { id: "desc" }],
        skip: offset(req.query.page, req.query.limit),
        take: req.query.limit,
      }),
    ]);
    const data = rows.map(({ patients, users_triggered_by, users_responsible, ...emergency }) => ({
      ...present(emergency),
      patient: present(patients),
      triggeredBy: present(users_triggered_by),
      responsible: present(users_responsible),
    }));
    res.json({ data, meta: pageMeta(req.query.page, req.query.limit, total) });
  }),
);

router.post(
  "/",
  validate(z.object({
    patientId: z.string().regex(/^[A-Za-z0-9_-]+$/).nullish(),
    type: z.string().trim().min(2).max(80),
    severity: z.enum(["critica", "alta", "moderada"]),
    location: z.string().trim().min(2).max(160),
    description: z.string().trim().min(10).max(2000),
    triggeredAt: z.coerce.date().optional(),
  })),
  asyncHandler(async (req, res) => {
    if (req.body.patientId) {
      const patient = await prisma.patients.findUnique({
        where: { id: req.body.patientId },
        select: { id: true },
      });
      if (!patient) notFound("Idoso não encontrado.");
    }

    const row = await prisma.$transaction(async (tx) => {
      const emergency = await tx.emergencies.create({
        data: {
          patient_id: req.body.patientId ?? null,
          type: req.body.type,
          severity: req.body.severity,
          location: req.body.location,
          description: req.body.description,
          status: "aberta",
          triggered_by_id: req.user.id,
          triggered_at: req.body.triggeredAt ?? new Date(),
        },
      });
      await addEvent(tx, {
        emergencyId: emergency.id,
        actorId: req.user.id,
        type: "acionamento",
        description: req.body.description,
        metadata: { severity: emergency.severity, location: emergency.location },
      });
      return emergency;
    });
    res.status(201).json(present(row));
  }),
);

router.get("/:id/eventos", asyncHandler(async (req, res) => {
  const emergency = await prisma.emergencies.findUnique({
    where: { id: req.params.id },
    select: { id: true },
  });
  if (!emergency) notFound("Emergência não encontrada.");

  const rows = await prisma.emergency_events.findMany({
    where: { emergency_id: emergency.id },
    include: { users: { select: { id: true, name: true } } },
    orderBy: [{ occurred_at: "asc" }, { id: "asc" }],
  });
  res.json({
    data: rows.map(({ users, ...event }) => ({
      ...present(event),
      actor: present(users),
    })),
  });
}));

router.patch("/:id/assumir", asyncHandler(async (req, res) => {
  const row = await prisma.$transaction(async (tx) => {
    const current = await tx.emergencies.findUnique({ where: { id: req.params.id } });
    if (!current) notFound("Emergência não encontrada.");
    if (current.status !== "aberta") {
      throw new HttpError(409, "Somente emergências abertas podem ser assumidas.");
    }

    const changed = await tx.emergencies.updateMany({
      where: { id: current.id, status: "aberta" },
      data: {
        status: "em_atendimento",
        responsible_id: req.user.id,
        updated_at: new Date(),
      },
    });
    if (changed.count !== 1) throw new HttpError(409, "A emergência foi alterada por outro usuário.");

    const emergency = await tx.emergencies.findUnique({ where: { id: current.id } });
    await addEvent(tx, {
      emergencyId: current.id,
      actorId: req.user.id,
      type: "atendimento_assumido",
      description: "Atendimento assumido.",
      metadata: { statusAnterior: "aberta", statusNovo: "em_atendimento" },
    });
    return emergency;
  });
  res.json(present(row));
}));

router.post(
  "/:id/eventos",
  validate(z.object({
    type: z.enum(["conduta", "samu", "familia"]),
    description: z.string().trim().min(2).max(2000),
    occurredAt: z.coerce.date().optional(),
    metadata: z.record(z.string(), z.unknown()).optional(),
  })),
  asyncHandler(async (req, res) => {
    const row = await prisma.$transaction(async (tx) => {
      const emergency = await tx.emergencies.findUnique({ where: { id: req.params.id } });
      if (!emergency) notFound("Emergência não encontrada.");
      if (emergency.status === "resolvida") {
        throw new HttpError(409, "Não é possível adicionar eventos a uma emergência resolvida.");
      }
      const event = await addEvent(tx, {
        emergencyId: emergency.id,
        actorId: req.user.id,
        type: req.body.type,
        description: req.body.description,
        occurredAt: req.body.occurredAt,
        metadata: req.body.metadata,
      });
      return event;
    });
    res.status(201).json(present(row));
  }),
);

router.patch(
  "/:id/encaminhar",
  validate(z.object({
    destination: z.string().trim().min(2).max(160),
    description: z.string().trim().min(2).max(2000),
  })),
  asyncHandler(async (req, res) => {
    const row = await prisma.$transaction(async (tx) => {
      const current = await tx.emergencies.findUnique({ where: { id: req.params.id } });
      if (!current) notFound("Emergência não encontrada.");
      if (current.status !== "em_atendimento") {
        throw new HttpError(409, "Assuma o atendimento antes de encaminhar a emergência.");
      }

      const changed = await tx.emergencies.updateMany({
        where: { id: current.id, status: "em_atendimento" },
        data: {
          status: "encaminhada",
          destination: req.body.destination,
          updated_at: new Date(),
        },
      });
      if (changed.count !== 1) throw new HttpError(409, "A emergência foi alterada por outro usuário.");

      const emergency = await tx.emergencies.findUnique({ where: { id: current.id } });
      await addEvent(tx, {
        emergencyId: current.id,
        actorId: req.user.id,
        type: "encaminhamento",
        description: req.body.description,
        metadata: { destination: req.body.destination },
      });
      return emergency;
    });
    res.json(present(row));
  }),
);

router.patch(
  "/:id/resolver",
  validate(z.object({
    outcome: z.string().trim().min(2).max(120),
    closureSummary: z.string().trim().min(2).max(2000),
  })),
  asyncHandler(async (req, res) => {
    const row = await prisma.$transaction(async (tx) => {
      const current = await tx.emergencies.findUnique({ where: { id: req.params.id } });
      if (!current) notFound("Emergência não encontrada.");
      if (!["em_atendimento", "encaminhada"].includes(current.status)) {
        throw new HttpError(409, "Somente um atendimento assumido pode ser resolvido.");
      }

      const closedAt = new Date();
      const changed = await tx.emergencies.updateMany({
        where: { id: current.id, status: current.status },
        data: {
          status: "resolvida",
          outcome: req.body.outcome,
          closure_summary: req.body.closureSummary,
          closed_at: closedAt,
          updated_at: closedAt,
        },
      });
      if (changed.count !== 1) throw new HttpError(409, "A emergência foi alterada por outro usuário.");

      const emergency = await tx.emergencies.findUnique({ where: { id: current.id } });
      await addEvent(tx, {
        emergencyId: current.id,
        actorId: req.user.id,
        type: "encerramento",
        description: req.body.closureSummary,
        metadata: {
          statusAnterior: current.status,
          statusNovo: "resolvida",
          outcome: req.body.outcome,
        },
      });
      return emergency;
    });
    res.json(present(row));
  }),
);

export default router;
