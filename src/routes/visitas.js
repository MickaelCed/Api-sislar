import { Router } from "express";
import { z } from "zod";
import { audit, notFound } from "../db/helpers.js";
import { present, prisma } from "../db/prisma.js";
import { HttpError } from "../lib/httpError.js";
import { asyncHandler } from "../middleware/async.js";
import { requireAuth, requirePerm } from "../middleware/auth.js";
import { validate } from "../middleware/validate.js";

const router = Router();
const relations = [
  "Filho(a)",
  "Neto(a)",
  "Cônjuge",
  "Irmão(ã)",
  "Sobrinho(a)",
  "Amigo(a)",
  "Representante legal",
  "Outro",
];

router.use(requireAuth);

async function recordVisitHistory(tx, { visitId, actorId, action, details }) {
  await tx.visit_history.create({
    data: {
      visit_id: visitId,
      actor_id: actorId,
      action,
      details,
    },
  });
}

function visitResponse(row) {
  const { patients, ...visit } = row;
  return {
    ...present(visit),
    patient: present(patients),
  };
}

async function transitionVisit(req, res, { from, to, action, changes = {}, details = {} }) {
  const row = await prisma.$transaction(async (tx) => {
    const current = await tx.visits.findUnique({ where: { id: req.params.id } });
    if (!current) notFound("Visita não encontrada.");
    if (!from.includes(current.status)) {
      throw new HttpError(409, `A visita não pode passar de '${current.status}' para '${to}'.`);
    }

    const changed = await tx.visits.updateMany({
      where: { id: current.id, status: current.status },
      data: { ...changes, status: to, updated_at: new Date() },
    });
    if (changed.count !== 1) throw new HttpError(409, "A visita foi alterada por outro usuário.");

    const visit = await tx.visits.findUnique({
      where: { id: current.id },
      include: { patients: { select: { id: true, name: true } } },
    });
    await recordVisitHistory(tx, {
      visitId: current.id,
      actorId: req.user.id,
      action,
      details: { statusAnterior: current.status, statusNovo: to, ...details },
    });
    return visit;
  });
  res.json(visitResponse(row));
}

router.get("/", requirePerm("modulo.visitas"), asyncHandler(async (_req, res) => {
  const rows = await prisma.visits.findMany({
    include: { patients: { select: { id: true, name: true } } },
    orderBy: { visit_start_at: "desc" },
  });
  res.json({
    data: rows.map(({ patients, ...visit }) => ({
      ...present(visit),
      patient: present(patients),
    })),
  });
}));

const visitSchema = z.object({
  patientId: z.string().regex(/^[A-Za-z0-9_-]+$/),
  visitorName: z.string().trim().min(3).max(120),
  relation: z.enum(relations),
  document: z.string().trim().max(40).nullish(),
  phone: z.string().trim().max(30).nullish(),
  companions: z.number().int().min(0).max(3).default(0),
  visitType: z.enum(["agendada", "avulsa"]),
  visitStartAt: z.coerce.date(),
  visitEndAt: z.coerce.date(),
  notes: z.string().trim().max(500).nullish(),
}).refine((value) => value.visitEndAt > value.visitStartAt, {
  message: "O fim da visita deve ser posterior ao início.",
  path: ["visitEndAt"],
});

router.post(
  "/",
  requirePerm("modulo.visitas"),
  validate(visitSchema),
  asyncHandler(async (req, res) => {
    const patient = await prisma.patients.findUnique({
      where: { id: req.body.patientId },
      select: { id: true },
    });
    if (!patient) notFound("Idoso não encontrado.");

    const checkInAt = req.body.visitType === "avulsa" ? new Date() : null;
    const row = await prisma.$transaction(async (tx) => {
      const visit = await tx.visits.create({
        data: {
          patient_id: patient.id,
          visitor_name: req.body.visitorName,
          relation: req.body.relation,
          document: req.body.document ?? null,
          phone: req.body.phone ?? null,
          companions: req.body.companions,
          visit_type: req.body.visitType,
          status: checkInAt ? "presente" : "agendada",
          visit_start_at: req.body.visitStartAt,
          visit_end_at: req.body.visitEndAt,
          check_in_at: checkInAt,
          notes: req.body.notes ?? null,
          created_by: req.user.id,
        },
      });
      await recordVisitHistory(tx, {
        visitId: visit.id,
        actorId: req.user.id,
        action: checkInAt ? "checked_in" : "scheduled",
        details: { statusNovo: visit.status, visitType: visit.visit_type },
      });
      return visit;
    });
    res.status(201).json(present(row));
  }),
);

router.get("/:id/historico", requirePerm("modulo.visitas"), asyncHandler(async (req, res) => {
  const visit = await prisma.visits.findUnique({
    where: { id: req.params.id },
    select: { id: true },
  });
  if (!visit) notFound("Visita não encontrada.");

  const history = await prisma.visit_history.findMany({
    where: { visit_id: visit.id },
    include: { users: { select: { id: true, name: true } } },
    orderBy: [{ created_at: "asc" }, { id: "asc" }],
  });
  res.json({
    data: history.map(({ users, ...item }) => ({
      ...present(item),
      actor: present(users),
    })),
  });
}));

router.patch(
  "/:id/check-in",
  requirePerm("modulo.visitas"),
  asyncHandler(async (req, res) => {
    await transitionVisit(req, res, {
      from: ["agendada"],
      to: "presente",
      action: "checked_in",
      changes: { check_in_at: new Date() },
    });
  }),
);

router.patch(
  "/:id/check-out",
  requirePerm("modulo.visitas"),
  asyncHandler(async (req, res) => {
    await transitionVisit(req, res, {
      from: ["presente"],
      to: "realizada",
      action: "checked_out",
      changes: { check_out_at: new Date() },
    });
  }),
);

router.patch(
  "/:id/reschedule",
  requirePerm("modulo.visitas"),
  validate(z.object({
    visitStartAt: z.coerce.date(),
    visitEndAt: z.coerce.date(),
  }).refine((value) => value.visitEndAt > value.visitStartAt, {
    message: "O fim da visita deve ser posterior ao início.",
    path: ["visitEndAt"],
  })),
  asyncHandler(async (req, res) => {
    const row = await prisma.$transaction(async (tx) => {
      const current = await tx.visits.findUnique({ where: { id: req.params.id } });
      if (!current) notFound("Visita não encontrada.");
      if (current.status !== "agendada") {
        throw new HttpError(409, "Somente visitas agendadas podem ser reagendadas.");
      }

      const changed = await tx.visits.updateMany({
        where: {
          id: current.id,
          status: "agendada",
          visit_start_at: current.visit_start_at,
          visit_end_at: current.visit_end_at,
        },
        data: {
          visit_start_at: req.body.visitStartAt,
          visit_end_at: req.body.visitEndAt,
          updated_at: new Date(),
        },
      });
      if (changed.count !== 1) throw new HttpError(409, "A visita foi alterada por outro usuário.");

      const visit = await tx.visits.findUnique({
        where: { id: current.id },
        include: { patients: { select: { id: true, name: true } } },
      });
      await recordVisitHistory(tx, {
        visitId: current.id,
        actorId: req.user.id,
        action: "rescheduled",
        details: {
          visitStartAtAnterior: current.visit_start_at,
          visitEndAtAnterior: current.visit_end_at,
          visitStartAtNovo: req.body.visitStartAt,
          visitEndAtNovo: req.body.visitEndAt,
        },
      });
      return visit;
    });
    res.json(visitResponse(row));
  }),
);

router.patch(
  "/:id/cancel",
  requirePerm("modulo.visitas"),
  validate(z.object({ reason: z.string().trim().min(2).max(500) })),
  asyncHandler(async (req, res) => {
    await transitionVisit(req, res, {
      from: ["agendada"],
      to: "cancelada",
      action: "cancelled",
      changes: { cancel_reason: req.body.reason },
      details: { reason: req.body.reason },
    });
  }),
);

router.patch(
  "/:id/no-show",
  requirePerm("modulo.visitas"),
  validate(z.object({ reason: z.string().trim().min(2).max(500) })),
  asyncHandler(async (req, res) => {
    await transitionVisit(req, res, {
      from: ["agendada"],
      to: "nao_compareceu",
      action: "no_show",
      details: { reason: req.body.reason },
    });
  }),
);

export default router;
