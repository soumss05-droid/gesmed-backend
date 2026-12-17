const crypto = require("crypto");
const prisma = require("../config/prisma");
const { recalculerStatutStock } = require("./stocks.controller");

// Correction sur place d'un lot saisi manuellement (numero de lot, date de peremption).
// Condition : lot saisi manuellement, jamais lie a un bordereau de livraison, sans demande
// de destruction. Chaque correction est tracee et notifiee. La diminution de quantite
// n'est PAS geree ici : elle passe par l'inventaire physique (decision du programme).

let infrastructurePrete = false;

async function assurerInfrastructure() {
  if (infrastructurePrete) return;
  await prisma.$executeRawUnsafe(
    'CREATE TABLE IF NOT EXISTS "corrections_lot" (' +
      '"id" TEXT PRIMARY KEY, ' +
      '"lot_id" TEXT NOT NULL, ' +
      '"etablissement_id" TEXT NOT NULL, ' +
      '"produit_id" TEXT NOT NULL, ' +
      '"utilisateur_id" TEXT NOT NULL, ' +
      '"champ" TEXT NOT NULL, ' +
      '"ancienne_valeur" TEXT, ' +
      '"nouvelle_valeur" TEXT, ' +
      '"motif" TEXT NOT NULL, ' +
      '"date_correction" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP)'
  );
  await prisma.$executeRawUnsafe(
    'CREATE INDEX IF NOT EXISTS "idx_corrections_lot_date" ON "corrections_lot" ("date_correction")'
  );
  await prisma.$executeRawUnsafe('ALTER TYPE "TypeNotification" ADD VALUE IF NOT EXISTS \'CORRECTION_LOT\'');
  infrastructurePrete = true;
}

function erreurMetier(message, statut) {
  const e = new Error(message);
  e.metier = true;
  e.statutHttp = statut || 400;
  return e;
}

function repondreErreur(res, e, contexte) {
  if (e && e.metier) return res.status(e.statutHttp || 400).json({ erreur: e.message });
  console.error("Erreur " + contexte + " :", e);
  return res.status(500).json({ erreur: "Erreur serveur." });
}

// Notification (ne bloque jamais l'operation).
async function notifier({ etablissementId, etablissementAuteurId, message, produitId }) {
  try {
    await prisma.$executeRawUnsafe(
      'INSERT INTO "notifications" ("id", "etablissement_id", "etablissement_auteur_id", "type", "message", "produit_id") VALUES ($1, $2, $3, $4::"TypeNotification", $5, $6)',
      crypto.randomUUID(),
      etablissementId,
      etablissementAuteurId || null,
      "CORRECTION_LOT",
      message,
      produitId || null
    );
  } catch (e) {
    console.error("Erreur lors de la creation d'une notification de correction de lot :", e);
  }
}

function jourIso(d) {
  return new Date(d).toISOString().slice(0, 10);
}

// PATCH /stocks/lots/:lotId/corriger   { numeroLot?, datePeremption?, motif }
async function corrigerLot(req, res) {
  try {
    const { etablissementId, utilisateurId, role } = req.utilisateur;
    const corps = req.body || {};
    const motif = String(corps.motif || "").trim();
    if (motif.length < 5) {
      throw erreurMetier("Le motif de la correction est obligatoire (5 caract\u00e8res minimum).");
    }
    const numeroBrut = corps.numeroLot !== undefined && corps.numeroLot !== null ? String(corps.numeroLot) : null;
    const peremptionBrute = corps.datePeremption ? String(corps.datePeremption) : null;
    if (numeroBrut === null && !peremptionBrute) {
      throw erreurMetier("Indiquez le nouveau num\u00e9ro de lot et/ou la nouvelle date de p\u00e9remption.");
    }

    await assurerInfrastructure();

    const lot = await prisma.lot.findUnique({
      where: { id: req.params.lotId },
      include: {
        produit: { select: { id: true, nom: true, programmeId: true } },
        etablissement: { select: { id: true, nom: true, moughataaId: true } },
        mouvements: { select: { type: true, referenceType: true } },
        _count: { select: { blLignes: true, demandesDestruction: true } },
      },
    });
    if (!lot) throw erreurMetier("Lot introuvable.", 404);
    if (role !== "ADMIN" && lot.etablissementId !== etablissementId) {
      throw erreurMetier("Ce lot n'appartient pas \u00e0 votre \u00e9tablissement.", 403);
    }

    const saisiManuellement = lot.mouvements.some((m) => m.type === "ENTREE" && m.referenceType === "MANUEL");
    const recuParCircuit = lot.mouvements.some((m) => m.referenceType === "BL" || m.referenceType === "REQUISITION");
    if (!saisiManuellement) {
      throw erreurMetier(
        "Ce lot n'a pas \u00e9t\u00e9 saisi manuellement : il ne peut pas \u00eatre corrig\u00e9 ici. Utilisez l'inventaire physique.",
        409
      );
    }
    if (recuParCircuit || lot._count.blLignes > 0) {
      throw erreurMetier(
        "Ce lot est li\u00e9 \u00e0 un bordereau de livraison (re\u00e7u ou exp\u00e9di\u00e9) : il ne peut pas \u00eatre corrig\u00e9 ici. Utilisez l'inventaire physique.",
        409
      );
    }
    if (lot._count.demandesDestruction > 0) {
      throw erreurMetier("Une demande de destruction existe pour ce lot : correction impossible.", 409);
    }

    const modifications = [];
    let numeroFinal = lot.numeroLot;
    let peremptionFinale = lot.datePeremption;

    if (numeroBrut !== null) {
      const normalise = numeroBrut.trim().replace(/\s+/g, " ").toUpperCase();
      if (!normalise) throw erreurMetier("Le num\u00e9ro de lot ne peut pas \u00eatre vide.");
      if (normalise !== lot.numeroLot) {
        const doublon = await prisma.lot.findFirst({
          where: {
            etablissementId: lot.etablissementId,
            numeroLot: { equals: normalise, mode: "insensitive" },
            NOT: { id: lot.id },
          },
          select: { id: true },
        });
        if (doublon) {
          throw erreurMetier("Le num\u00e9ro de lot \u00ab " + normalise + " \u00bb existe d\u00e9j\u00e0 dans cet \u00e9tablissement.", 409);
        }
        modifications.push({ champ: "numeroLot", ancienne: lot.numeroLot, nouvelle: normalise });
        numeroFinal = normalise;
      }
    }

    if (peremptionBrute) {
      const d = new Date(peremptionBrute);
      if (Number.isNaN(d.getTime())) throw erreurMetier("Date de p\u00e9remption invalide.");
      if (jourIso(d) !== jourIso(lot.datePeremption)) {
        modifications.push({ champ: "datePeremption", ancienne: jourIso(lot.datePeremption), nouvelle: jourIso(d) });
        peremptionFinale = d;
      }
    }

    if (modifications.length === 0) {
      throw erreurMetier("Aucune modification : les valeurs indiqu\u00e9es sont identiques \u00e0 celles du lot.");
    }

    await prisma.$transaction(async (tx) => {
      await tx.lot.update({ where: { id: lot.id }, data: { numeroLot: numeroFinal, datePeremption: peremptionFinale } });
      for (const m of modifications) {
        await tx.$executeRawUnsafe(
          'INSERT INTO "corrections_lot" ("id", "lot_id", "etablissement_id", "produit_id", "utilisateur_id", "champ", "ancienne_valeur", "nouvelle_valeur", "motif") VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)',
          crypto.randomUUID(),
          lot.id,
          lot.etablissementId,
          lot.produitId,
          utilisateurId,
          m.champ,
          m.ancienne,
          m.nouvelle,
          motif
        );
      }
    });

    const peremptionChangee = modifications.some((m) => m.champ === "datePeremption");
    if (peremptionChangee) {
      try {
        await recalculerStatutStock(lot.produitId, lot.etablissementId);
      } catch (e) {
        console.error("Erreur lors du recalcul du statut du stock apres correction :", e);
      }
    }

    // Information : l'etablissement ; si peremption modifiee, aussi le GAS Moughataa
    // de la moughataa et le GAS du programme du produit.
    const auteur = await prisma.utilisateur.findUnique({ where: { id: utilisateurId }, select: { nomComplet: true } });
    const detail = modifications
      .map((m) => (m.champ === "numeroLot" ? "num\u00e9ro " : "p\u00e9remption ") + m.ancienne + " \u2192 " + m.nouvelle)
      .join(" ; ");
    const message =
      "Correction de lot (" + lot.produit.nom + ") \u00e0 " + lot.etablissement.nom + " : " + detail +
      ". Motif : " + motif + (auteur ? " (par " + auteur.nomComplet + ")" : "");

    const destinataires = new Set([lot.etablissementId]);
    if (peremptionChangee) {
      if (lot.etablissement.moughataaId) {
        const gas = await prisma.etablissement.findMany({
          where: { type: "GAS_MOUGHATAA", moughataaId: lot.etablissement.moughataaId, actif: true },
          select: { id: true },
        });
        gas.forEach((g) => destinataires.add(g.id));
      }
      if (lot.produit.programmeId) {
        const programme = await prisma.etablissement.findMany({
          where: { type: "GAS_PROGRAMME_NATIONAL", programmeId: lot.produit.programmeId, actif: true },
          select: { id: true },
        });
        programme.forEach((g) => destinataires.add(g.id));
      }
    }
    for (const id of destinataires) {
      await notifier({ etablissementId: id, etablissementAuteurId: etablissementId, message, produitId: lot.produitId });
    }

    return res.json({
      message: "Lot corrig\u00e9. La correction est trac\u00e9e et les responsables sont inform\u00e9s.",
      lotId: lot.id,
      modifications,
    });
  } catch (e) {
    return repondreErreur(res, e, "correction de lot");
  }
}

// GET /stocks/lots/corrections : journal des corrections (ADMIN et AUDITEUR : tout ;
// GAS Programme national : produits de son programme).
async function listerCorrections(req, res) {
  try {
    const { role, etablissementId } = req.utilisateur;
    await assurerInfrastructure();

    const lignes = await prisma.$queryRawUnsafe(
      'SELECT "id", "lot_id" AS "lotId", "etablissement_id" AS "etablissementId", "produit_id" AS "produitId", "utilisateur_id" AS "utilisateurId", "champ", "ancienne_valeur" AS "ancienneValeur", "nouvelle_valeur" AS "nouvelleValeur", "motif", "date_correction" AS "dateCorrection" FROM "corrections_lot" ORDER BY "date_correction" DESC LIMIT 500'
    );
    if (lignes.length === 0) return res.json([]);

    const produits = await prisma.produit.findMany({
      where: { id: { in: [...new Set(lignes.map((l) => l.produitId))] } },
      select: { id: true, nom: true, programmeId: true },
    });
    const etabs = await prisma.etablissement.findMany({
      where: { id: { in: [...new Set(lignes.map((l) => l.etablissementId))] } },
      select: { id: true, nom: true },
    });
    const users = await prisma.utilisateur.findMany({
      where: { id: { in: [...new Set(lignes.map((l) => l.utilisateurId))] } },
      select: { id: true, nomComplet: true },
    });
    const parProduit = new Map(produits.map((p) => [p.id, p]));
    const parEtab = new Map(etabs.map((e) => [e.id, e.nom]));
    const parUser = new Map(users.map((u) => [u.id, u.nomComplet]));

    let visibles = lignes;
    if (role === "GAS_PROGRAMME_NATIONAL") {
      const moi = await prisma.etablissement.findUnique({ where: { id: etablissementId }, select: { programmeId: true } });
      const programmeId = moi ? moi.programmeId : null;
      visibles = lignes.filter((l) => {
        const p = parProduit.get(l.produitId);
        return p && programmeId && p.programmeId === programmeId;
      });
    }

    return res.json(
      visibles.slice(0, 200).map((l) => ({
        id: l.id,
        dateCorrection: l.dateCorrection,
        etablissement: parEtab.get(l.etablissementId) || null,
        produit: parProduit.get(l.produitId) ? parProduit.get(l.produitId).nom : null,
        champ: l.champ,
        ancienneValeur: l.ancienneValeur,
        nouvelleValeur: l.nouvelleValeur,
        motif: l.motif,
        auteur: parUser.get(l.utilisateurId) || null,
      }))
    );
  } catch (e) {
    return repondreErreur(res, e, "liste des corrections de lots");
  }
}

// GET /stocks/lots/corrigibles : lots de l'etablissement de l'utilisateur qui remplissent
// les conditions de correction sur place (saisis manuellement, jamais lies a un bordereau
// de livraison, sans demande de destruction).
async function lotsCorrigibles(req, res) {
  try {
    const { etablissementId } = req.utilisateur;
    if (!etablissementId) return res.json([]);

    const lots = await prisma.lot.findMany({
      where: {
        etablissementId,
        mouvements: {
          some: { type: "ENTREE", referenceType: "MANUEL" },
          none: { referenceType: { in: ["BL", "REQUISITION"] } },
        },
        blLignes: { none: {} },
        demandesDestruction: { none: {} },
      },
      select: {
        id: true,
        numeroLot: true,
        datePeremption: true,
        quantite: true,
        dateReception: true,
        produit: { select: { nom: true } },
      },
      orderBy: { dateReception: "desc" },
      take: 300,
    });

    return res.json(
      lots.map((l) => ({
        id: l.id,
        numeroLot: l.numeroLot,
        datePeremption: l.datePeremption,
        quantite: l.quantite,
        dateReception: l.dateReception,
        produit: l.produit ? l.produit.nom : null,
      }))
    );
  } catch (e) {
    return repondreErreur(res, e, "liste des lots corrigibles");
  }
}

// Perimetre du retrait : ADMIN partout ; medecin chef de moughataa dans sa moughataa.
async function verifierPerimetreRetrait(role, etablissementId, etabLot) {
  if (role === "ADMIN") return;
  if (role !== "MEDECIN_CHEF_MOUGHATAA") {
    throw erreurMetier("Action r\u00e9serv\u00e9e \u00e0 l'administrateur et au m\u00e9decin chef de moughataa.", 403);
  }
  const moi = etablissementId
    ? await prisma.etablissement.findUnique({ where: { id: etablissementId }, select: { moughataaId: true } })
    : null;
  if (!moi || !moi.moughataaId || moi.moughataaId !== etabLot.moughataaId) {
    throw erreurMetier("Ce lot n'appartient pas \u00e0 votre moughataa.", 403);
  }
}

// POST /stocks/lots/:lotId/retirer   { quantite?, motif }
// Retire tout ou partie d'un lot saisi par erreur. Sans "quantite" : tout le lot.
async function retirerLot(req, res) {
  try {
    const { etablissementId, utilisateurId, role } = req.utilisateur;
    const corps = req.body || {};
    const motif = String(corps.motif || "").trim();
    if (motif.length < 5) {
      throw erreurMetier("Le motif du retrait est obligatoire (5 caract\u00e8res minimum).");
    }

    await assurerInfrastructure();

    const lot = await prisma.lot.findUnique({
      where: { id: req.params.lotId },
      include: {
        produit: { select: { id: true, nom: true, programmeId: true } },
        etablissement: { select: { id: true, nom: true, moughataaId: true } },
        mouvements: { select: { type: true, referenceType: true } },
        _count: { select: { blLignes: true, demandesDestruction: true } },
      },
    });
    if (!lot) throw erreurMetier("Lot introuvable.", 404);
    await verifierPerimetreRetrait(role, etablissementId, lot.etablissement);

    const saisiManuellement = lot.mouvements.some((m) => m.type === "ENTREE" && m.referenceType === "MANUEL");
    const recuParCircuit = lot.mouvements.some((m) => m.referenceType === "BL" || m.referenceType === "REQUISITION");
    if (!saisiManuellement) {
      throw erreurMetier("Ce lot n'a pas \u00e9t\u00e9 saisi manuellement : il ne peut pas \u00eatre retir\u00e9 ici.", 409);
    }
    if (recuParCircuit || lot._count.blLignes > 0) {
      throw erreurMetier("Ce lot est li\u00e9 \u00e0 un bordereau de livraison : il ne peut pas \u00eatre retir\u00e9 ici.", 409);
    }
    if (lot._count.demandesDestruction > 0) {
      throw erreurMetier("Une demande de destruction existe pour ce lot : retrait impossible.", 409);
    }

    const quantiteLot = lot.quantite;
    const brute = corps.quantite;
    const aRetirer = brute === undefined || brute === null || brute === "" ? quantiteLot : Number(brute);
    if (!Number.isInteger(aRetirer) || aRetirer <= 0) {
      throw erreurMetier("La quantit\u00e9 \u00e0 retirer doit \u00eatre un nombre entier positif.");
    }
    if (aRetirer > quantiteLot) {
      throw erreurMetier("Quantit\u00e9 sup\u00e9rieure au stock restant du lot (" + quantiteLot + ").", 409);
    }

    await prisma.$transaction(
      async (tx) => {
        const courant = await tx.lot.findUnique({ where: { id: lot.id }, select: { quantite: true } });
        if (!courant || courant.quantite < aRetirer) {
          throw erreurMetier("Le stock de ce lot a chang\u00e9 : rechargez la liste et recommencez.", 409);
        }
        await tx.lot.update({ where: { id: lot.id }, data: { quantite: { decrement: aRetirer } } });
        await tx.mouvementStock.create({
          data: {
            lotId: lot.id,
            type: "AJUSTEMENT",
            quantite: aRetirer,
            referenceType: "MANUEL",
            referenceId: lot.id,
            utilisateurId,
          },
        });
        await tx.stock.update({
          where: { produitId_etablissementId: { produitId: lot.produitId, etablissementId: lot.etablissementId } },
          data: { quantiteTotale: { decrement: aRetirer } },
        });
        await tx.$executeRawUnsafe(
          'INSERT INTO "corrections_lot" ("id", "lot_id", "etablissement_id", "produit_id", "utilisateur_id", "champ", "ancienne_valeur", "nouvelle_valeur", "motif") VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)',
          crypto.randomUUID(),
          lot.id,
          lot.etablissementId,
          lot.produitId,
          utilisateurId,
          "quantite",
          String(quantiteLot),
          String(quantiteLot - aRetirer),
          motif
        );
      },
      { timeout: 30000, maxWait: 10000 }
    );

    try {
      await recalculerStatutStock(lot.produitId, lot.etablissementId);
    } catch (e) {
      console.error("Erreur lors du recalcul du statut du stock apres retrait :", e);
    }

    // Produit saisi par erreur puis entierement retire : si l'unite n'a plus aucun stock de
    // ce produit et qu'il n'a jamais eu d'activite reelle (saisie manuelle et retraits seulement),
    // la ligne de stock est supprimee pour ne pas laisser une fausse rupture a justifier.
    try {
      const lotsProduit = await prisma.lot.findMany({
        where: { produitId: lot.produitId, etablissementId: lot.etablissementId },
        include: {
          mouvements: { select: { referenceType: true } },
          _count: { select: { blLignes: true, demandesDestruction: true } },
        },
      });
      const activiteReelle = lotsProduit.some(
        (l) => l.quantite > 0 || l._count.blLignes > 0 || l._count.demandesDestruction > 0 || l.mouvements.some((m) => m.referenceType !== "MANUEL")
      );
      if (!activiteReelle) {
        await prisma.stock.deleteMany({
          where: { produitId: lot.produitId, etablissementId: lot.etablissementId, quantiteTotale: { lte: 0 } },
        });
      }
    } catch (e) {
      console.error("Erreur lors du nettoyage de la ligne de stock apres retrait :", e);
    }

    const auteur = await prisma.utilisateur.findUnique({ where: { id: utilisateurId }, select: { nomComplet: true } });
    const message =
      "Retrait de stock saisi par erreur (" + lot.produit.nom + ", lot " + lot.numeroLot + ") \u00e0 " + lot.etablissement.nom +
      " : " + quantiteLot + " \u2192 " + (quantiteLot - aRetirer) + ". Motif : " + motif +
      (auteur ? " (par " + auteur.nomComplet + ")" : "");

    const destinataires = new Set([lot.etablissementId]);
    if (lot.etablissement.moughataaId) {
      const gas = await prisma.etablissement.findMany({
        where: { type: "GAS_MOUGHATAA", moughataaId: lot.etablissement.moughataaId, actif: true },
        select: { id: true },
      });
      gas.forEach((g) => destinataires.add(g.id));
    }
    if (lot.produit.programmeId) {
      const programme = await prisma.etablissement.findMany({
        where: { type: "GAS_PROGRAMME_NATIONAL", programmeId: lot.produit.programmeId, actif: true },
        select: { id: true },
      });
      programme.forEach((g) => destinataires.add(g.id));
    }
    for (const id of destinataires) {
      await notifier({ etablissementId: id, etablissementAuteurId: etablissementId, message, produitId: lot.produitId });
    }

    return res.json({
      message: "Stock retir\u00e9. Le retrait est trac\u00e9 et les responsables sont inform\u00e9s.",
      lotId: lot.id,
      quantiteRetiree: aRetirer,
      quantiteRestante: quantiteLot - aRetirer,
    });
  } catch (e) {
    return repondreErreur(res, e, "retrait de lot");
  }
}

// GET /stocks/lots/retirables?q=&etablissementId= : lots saisis manuellement, dans le perimetre.
async function lotsRetirables(req, res) {
  try {
    const { etablissementId, role } = req.utilisateur;
    const where = {
      quantite: { gt: 0 },
      mouvements: {
        some: { type: "ENTREE", referenceType: "MANUEL" },
        none: { referenceType: { in: ["BL", "REQUISITION"] } },
      },
      blLignes: { none: {} },
      demandesDestruction: { none: {} },
    };
    if (role !== "ADMIN") {
      const moi = etablissementId
        ? await prisma.etablissement.findUnique({ where: { id: etablissementId }, select: { moughataaId: true } })
        : null;
      if (!moi || !moi.moughataaId) return res.json([]);
      where.etablissement = { moughataaId: moi.moughataaId };
    }
    const filtreEtab = String(req.query.etablissementId || "").trim();
    if (filtreEtab) where.etablissementId = filtreEtab;
    const q = String(req.query.q || "").trim();
    if (q) where.etablissement = { ...(where.etablissement || {}), nom: { contains: q, mode: "insensitive" } };

    const lots = await prisma.lot.findMany({
      where,
      select: {
        id: true,
        numeroLot: true,
        datePeremption: true,
        quantite: true,
        dateReception: true,
        produit: { select: { nom: true } },
        etablissement: { select: { id: true, nom: true } },
      },
      orderBy: { dateReception: "desc" },
      take: 300,
    });

    return res.json(
      lots.map((l) => ({
        id: l.id,
        numeroLot: l.numeroLot,
        datePeremption: l.datePeremption,
        quantite: l.quantite,
        dateReception: l.dateReception,
        produit: l.produit ? l.produit.nom : null,
        etablissementId: l.etablissement ? l.etablissement.id : null,
        etablissement: l.etablissement ? l.etablissement.nom : null,
      }))
    );
  } catch (e) {
    return repondreErreur(res, e, "liste des lots retirables");
  }
}

module.exports = { corrigerLot, listerCorrections, lotsCorrigibles, retirerLot, lotsRetirables };
