const prisma = require("../config/prisma");
const { selectionnerLotFEFO, calculerCommandeSuggereePourEtablissement, recalculerStatutStock, creerOuIncrementerLot } = require("./stocks.controller");

const ORDRE_CIRCUIT = [
  "FORMATION_SANITAIRE",
  "GAS_MOUGHATAA",
  "GAS_DRS",
  "GAS_PROGRAMME_NATIONAL",
  "CAMEC",
];

async function creerRequisition(req, res) {
  const { etablissementId, role } = req.utilisateur;
  const { lignes, justification } = req.body;

  if (role !== "FORMATION_SANITAIRE") {
    return res.status(403).json({ erreur: "Seule une formation sanitaire peut créer une réquisition." });
  }
  if (!Array.isArray(lignes) || lignes.length === 0) {
    return res.status(400).json({ erreur: "Au moins un produit est requis." });
  }

  const etablissement = await prisma.etablissement.findUnique({
    where: { id: etablissementId },
    include: { moughataa: true },
  });

  const gasMoughataa = await prisma.etablissement.findFirst({
    where: { type: "GAS_MOUGHATAA", moughataaId: etablissement.moughataaId },
  });

  if (!gasMoughataa && !etablissement.approvisionnementDirectCamec) {
    return res.status(500).json({ erreur: "Aucun GAS Moughataa trouvé pour cette formation sanitaire." });
  }

  if (etablissement.approvisionnementDirectCamec) {
    const responsable = await prisma.userEtablissement.findFirst({
      where: { etablissementId, actif: true, role: { in: ["RESPONSABLE_FORMATION_SANITAIRE", "MEDECIN_CHEF_CENTRE"] } },
      select: { id: true },
    });
    if (!responsable) {
      return res.status(400).json({
        erreur: "Aucun compte responsable actif n'est rattach\u00e9 \u00e0 votre structure : sa r\u00e9quisition ne peut pas \u00eatre valid\u00e9e. Contactez le programme.",
      });
    }
  }

  // Regroupe les lignes du meme produit (somme des quantites) pour eviter les doublons.
  const quantiteParProduit = new Map();
  for (const l of lignes) {
    const quantite = Number(l.quantiteDemandee);
    if (!l.produitId || !Number.isInteger(quantite) || quantite <= 0) {
      return res.status(400).json({ erreur: "Chaque ligne doit avoir un produit et une quantit\u00e9 enti\u00e8re positive." });
    }
    quantiteParProduit.set(l.produitId, (quantiteParProduit.get(l.produitId) || 0) + quantite);
  }
  const lignesFusionnees = Array.from(quantiteParProduit, ([produitId, quantiteDemandee]) => ({ produitId, quantiteDemandee }));
  
  const requisition = await prisma.requisition.create({
    data: {
      etablissementDemandeurId: etablissementId,
      niveauActuelId: etablissement.approvisionnementDirectCamec ? etablissementId : gasMoughataa.id,
      statut: "EN_ATTENTE",
      justification: justification || null,
      lignes: {
        create: lignesFusionnees.map((l) => ({
          produitId: l.produitId,
          quantiteDemandee: l.quantiteDemandee,
          quantiteValidee: l.quantiteDemandee,
        })),
      },
    },
    include: { lignes: true },
  });

  return res.status(201).json(requisition);
}

// Aplatit `produit` (objet Prisma) en simple chaîne (le nom) sur un tableau
// de lignes — fonctionne pour les lignes de réquisition (RequisitionLigne)
// et les lignes de bordereau de livraison (BlLigne), qui portent toutes
// deux un champ `produit` une fois incluses. Convention commune à toutes
// les routes qui renvoient des lignes au frontend, pour ne jamais faire
// cohabiter `ligne.produit.nom` (objet) et `ligne.produit` (chaîne) selon
// l'endroit.
function aplatirLignes(lignes) {
  return lignes.map((ligne) => ({ ...ligne, produit: ligne.produit.nom }));
}

// GET /requisitions/a-valider
// Réquisitions en attente au niveau de l'utilisateur connecté (tous rôles
// validateurs : GAS Moughataa, GAS DRS, GAS Programme national, CAMEC).
//
// Pour chaque ligne, on attache deux informations calculées côté serveur,
// pour que le validateur voie l'écart avant de décider :
//  - quantiteNormale : ce que le système jugerait normal de commander pour
//    l'établissement demandeur (CMM/DMM + stock disponible cumulé).
//  - statutStockDemandeur : le statut actuel du stock du demandeur pour ce
//    produit (RUPTURE/SOUS_SEUIL/NORMAL/SURSTOCK).
//  - alerteSurstock : vrai si le demandeur est déjà en surstock sur ce
//    produit, ou si la quantité demandée dépasse largement (+50%) la
//    quantité normale calculée.
// Fonctionne identiquement à tous les niveaux du circuit (FOSA→Moughataa,
// Moughataa→DRS, DRS→Programme national).
//
// `produit` est ici systématiquement aplati en chaîne (le nom), pour
// s'aligner sur la convention déjà utilisée par stocks.controller.js
// (produitId + produit en string) plutôt que de renvoyer l'objet Prisma
// complet — évite au frontend de devoir écrire `ligne.produit?.nom` d'un
// côté et `ligne.produit` de l'autre selon l'endroit.
async function listerAValider(req, res) {
  const { etablissementId } = req.utilisateur;
  const requisitions = await prisma.requisition.findMany({
    where: {
      niveauActuelId: etablissementId,
      statut: { in: ["EN_ATTENTE", "REJETEE_POUR_CORRECTION"] },
    },
    include: { lignes: { include: { produit: true } }, etablissementDemandeur: { include: { moughataa: true } } },
    orderBy: { dateCreation: "asc" },
  });

  const suggestionsParDemandeur = new Map();
  const statutsParDemandeur = new Map();

  for (const requisition of requisitions) {
    const demandeurId = requisition.etablissementDemandeurId;
    // Wilaya du demandeur (directe, sinon via sa moughataa) : sert a proposer l'axe d'expedition.
    const etabDem = requisition.etablissementDemandeur;
    requisition.drsDemandeurId = etabDem ? etabDem.drsId || (etabDem.moughataa ? etabDem.moughataa.drsId : null) : null;

    if (!suggestionsParDemandeur.has(demandeurId)) {
      let suggestionMap = {};
      try {
        const suggestions = await calculerCommandeSuggereePourEtablissement(demandeurId);
        for (const s of suggestions) suggestionMap[s.produitId] = s.quantiteSuggeree;
      } catch (erreur) {
        console.error("Erreur lors du calcul de la commande suggérée pour l'alerte de validation :", erreur);
      }
      suggestionsParDemandeur.set(demandeurId, suggestionMap);

      const stocksDemandeur = await prisma.stock.findMany({ where: { etablissementId: demandeurId } });
      const statutMap = {};
      for (const s of stocksDemandeur) statutMap[s.produitId] = s.statut;
      statutsParDemandeur.set(demandeurId, statutMap);
    }

    const suggestionMap = suggestionsParDemandeur.get(demandeurId);
    const statutMap = statutsParDemandeur.get(demandeurId);

    requisition.lignes = requisition.lignes.map((ligne) => {
      const quantiteNormale = suggestionMap[ligne.produitId] ?? 0;
      const statutStockDemandeur = statutMap[ligne.produitId] || null;
      const alerteSurstock =
        statutStockDemandeur === "SURSTOCK" || ligne.quantiteValidee > quantiteNormale * 1.5;
      return {
        ...ligne,
        produit: ligne.produit.nom,
        quantiteNormale,
        statutStockDemandeur,
        alerteSurstock,
      };
    });
  }

  return res.json(requisitions);
}

// GET /requisitions/mes-requisitions
// `produit` est aplati en chaîne (via aplatirLignes) sur les lignes de la
// réquisition principale ET sur celles de chaque réquisition fille en cas de
// scission — même convention que listerAValider.
async function listerMesRequisitions(req, res) {
  const { etablissementId } = req.utilisateur;
  const requisitions = await prisma.requisition.findMany({
    where: { etablissementDemandeurId: etablissementId, requisitionParentId: null },
    include: {
      lignes: { include: { produit: true } },
      niveauActuel: { select: { nom: true } },
      axe: { select: { nom: true, frequenceJours: true, dureeLivraisonJours: true, prochainDepartPrevu: true, vehicule: true } },
      requisitionsEnfants: {
        include: {
          lignes: { include: { produit: true } },
          niveauActuel: { select: { nom: true } },
          axe: { select: { nom: true, frequenceJours: true, dureeLivraisonJours: true, prochainDepartPrevu: true, vehicule: true } },
        },
      },
    },
    orderBy: { dateCreation: "desc" },
  });

  const resultat = requisitions.map((r) => ({
    ...r,
    lignes: aplatirLignes(r.lignes),
    requisitionsEnfants: r.requisitionsEnfants.map((fille) => ({
      ...fille,
      lignes: aplatirLignes(fille.lignes),
    })),
  }));

  return res.json(resultat);
}

async function trouverEtablissementPrecedent(etabActuel, requisitionAJour) {
  const indexActuel = ORDRE_CIRCUIT.indexOf(etabActuel.type);
  const typePrecedent = ORDRE_CIRCUIT[indexActuel - 1];
  if (etabActuel.type === "GAS_PROGRAMME_NATIONAL") {
    const demandeurDirect = await prisma.etablissement.findUnique({ where: { id: requisitionAJour.etablissementDemandeurId } });
    if (demandeurDirect && demandeurDirect.type === "FORMATION_SANITAIRE" && demandeurDirect.approvisionnementDirectCamec) {
      return demandeurDirect;
    }
  }
  if (!typePrecedent) return null;

  if (typePrecedent === "FORMATION_SANITAIRE") {
    return prisma.etablissement.findUnique({ where: { id: requisitionAJour.etablissementDemandeurId } });
  }

  const demandeur = await prisma.etablissement.findUnique({
    where: { id: requisitionAJour.etablissementDemandeurId },
  });

  if (typePrecedent === "GAS_MOUGHATAA") {
    return prisma.etablissement.findFirst({
      where: { type: "GAS_MOUGHATAA", moughataaId: demandeur.moughataaId },
    });
  }

  if (typePrecedent === "GAS_DRS") {
    return prisma.etablissement.findFirst({
      where: { type: "GAS_DRS", drsId: demandeur.drsId },
    });
  }

  if (typePrecedent === "GAS_PROGRAMME_NATIONAL") {
    const programmeId = requisitionAJour.lignes[0]?.produit?.programmeId;
    return prisma.etablissement.findFirst({
      where: { type: "GAS_PROGRAMME_NATIONAL", programmeId },
    });
  }

  return null;
}

async function creerNotification({ etablissementId, etablissementAuteurId = null, type, message, requisitionId = null, produitId = null }) {
  try {
    await prisma.notification.create({
      data: { etablissementId, etablissementAuteurId, type, message, requisitionId, produitId },
    });
  } catch (erreur) {
    console.error("Erreur lors de la création d'une notification :", erreur);
  }
}

// Construit une description lisible des écarts de livraison, produit par
// produit, pour que la notification envoyée au demandeur soit exploitable
// sans qu'il ait besoin de revenir demander des précisions.
function decrireEcarts(repartition) {
  return repartition
    .filter((r) => r.aRemonter > 0)
    .map((r) => `${r.ligne.produit.nom} (livré ${r.aLivrer}/${r.ligne.quantiteValidee}, manque ${r.aRemonter})`)
    .join(" ; ");
}

// Erreur "métier" : porte un statut HTTP, pour que les points d'entrée
// (route directe ou appel interne depuis distribution.controller.js)
// puissent répondre de façon cohérente sans dupliquer la logique.
class ErreurMetier extends Error {
  constructor(statut, message) {
    super(message);
    this.statut = statut;
  }
}

// ---------------------------------------------------------------------------
// Livraison en cascade pour un établissement "exception" (approvisionnement
// direct CAMEC) : la CAMEC livre physiquement en un seul vrai trajet, mais le
// SYSTÈME enregistre la livraison comme si elle traversait chaque niveau
// intermédiaire (DRS, Moughataa), chacun confirmé automatiquement et
// instantanément — pour que les statistiques (CMM, DMM, performance) de ces
// niveaux restent justes. Seul le DERNIER maillon, vers le vrai destinataire
// physique, reste EN ATTENTE de confirmation manuelle : c'est là qu'un écart
// réel peut être constaté et arbitré, exactement comme un BL normal.
async function livrerEnCascadeException({ etablissementCamecId, etablissementFinalId, requisitionId, lignesALivrer, utilisateurId }) {
  const etablissementFinal = await prisma.etablissement.findUnique({
    where: { id: etablissementFinalId },
    include: { moughataa: true },
  });

  const drsId = etablissementFinal.moughataa?.drsId;

  if (!drsId) {
    throw new ErreurMetier(500, "Impossible de déterminer la région de l'établissement en approvisionnement direct.");
  }

  const drsEtab = await prisma.etablissement.findFirst({ where: { type: "GAS_DRS", drsId } });
  if (!drsEtab) {
    throw new ErreurMetier(500, "Aucun GAS DRS trouvé pour la région de cet établissement.");
  }

  const hops = [];
  if (etablissementFinal.type === "GAS_MOUGHATAA") {
    hops.push({ deId: etablissementCamecId, versId: drsEtab.id, autoConfirmer: true });
    hops.push({ deId: drsEtab.id, versId: etablissementFinal.id, autoConfirmer: false });
  } else {
    const moughataaEtab = await prisma.etablissement.findFirst({
      where: { type: "GAS_MOUGHATAA", moughataaId: etablissementFinal.moughataaId },
    });
    if (!moughataaEtab) {
      throw new ErreurMetier(500, "Aucun GAS Moughataa trouvé pour cette formation sanitaire.");
    }
    hops.push({ deId: etablissementCamecId, versId: drsEtab.id, autoConfirmer: true });
    hops.push({ deId: drsEtab.id, versId: moughataaEtab.id, autoConfirmer: true });
    hops.push({ deId: moughataaEtab.id, versId: etablissementFinal.id, autoConfirmer: false });
  }

  let blCourant = null;

  for (const hop of hops) {
    const lignesBl = [];
    for (const { produitId, quantite } of lignesALivrer) {
      const { lotsChoisis } = await selectionnerLotFEFO(produitId, hop.deId, quantite);
      for (const lotChoisi of lotsChoisis) {
        lignesBl.push({ produitId, lotId: lotChoisi.lotId, quantiteEnvoyee: lotChoisi.quantite });
      }
    }

    blCourant = await prisma.bordereauLivraison.create({
      data: {
        requisitionId,
        etablissementExpediteurId: hop.deId,
        etablissementDestinataireId: hop.versId,
        statut: "ENVOYE",
        lignes: { create: lignesBl },
      },
      include: { lignes: { include: { lot: true } } },
    });

    for (const lb of lignesBl) {
      await prisma.lot.update({ where: { id: lb.lotId }, data: { quantite: { decrement: lb.quantiteEnvoyee } } });
      await prisma.mouvementStock.create({
        data: {
          lotId: lb.lotId,
          type: "SORTIE",
          quantite: lb.quantiteEnvoyee,
          referenceType: "BL",
          referenceId: blCourant.id,
          utilisateurId,
        },
      });
    }
    const produitsExpedies = [...new Set(lignesBl.map((lb) => lb.produitId))];
    for (const pId of produitsExpedies) {
      const totalProduit = lignesBl.filter((lb) => lb.produitId === pId).reduce((acc, lb) => acc + lb.quantiteEnvoyee, 0);
      await prisma.stock.update({
        where: { produitId_etablissementId: { produitId: pId, etablissementId: hop.deId } },
        data: { quantiteTotale: { decrement: totalProduit } },
      });
      await recalculerStatutStock(pId, hop.deId);
    }

    if (hop.autoConfirmer) {
      for (const lb of blCourant.lignes) {
        const stockExistant = await prisma.stock.findUnique({
          where: { produitId_etablissementId: { produitId: lb.produitId, etablissementId: hop.versId } },
        });
        if (stockExistant) {
          await prisma.stock.update({
            where: { produitId_etablissementId: { produitId: lb.produitId, etablissementId: hop.versId } },
            data: { quantiteTotale: { increment: lb.quantiteEnvoyee } },
          });
        } else {
          const produit = await prisma.produit.findUnique({ where: { id: lb.produitId } });
          await prisma.stock.create({
            data: {
              produitId: lb.produitId,
              etablissementId: hop.versId,
              quantiteTotale: lb.quantiteEnvoyee,
              seuilMin: produit?.seuilMinDefaut ?? 0,
              seuilMax: produit?.seuilMaxDefaut ?? 0,
              statut: "RUPTURE",
            },
          });
        }
        await recalculerStatutStock(lb.produitId, hop.versId);

        const nouveauLot = await creerOuIncrementerLot({
          produitId: lb.produitId,
          etablissementId: hop.versId,
          numeroLot: lb.lot.numeroLot,
          datePeremption: lb.lot.datePeremption,
          prixUnitaire: lb.lot.prixUnitaire,
          quantite: lb.quantiteEnvoyee,
        });
        await prisma.mouvementStock.create({
          data: {
            lotId: nouveauLot.id,
            type: "ENTREE",
            quantite: lb.quantiteEnvoyee,
            referenceType: "BL",
            referenceId: blCourant.id,
            utilisateurId,
          },
        });
        await prisma.blLigne.update({
          where: { id: lb.id },
          data: { quantiteRecue: lb.quantiteEnvoyee, ecart: 0 },
        });
      }
      await prisma.bordereauLivraison.update({
        where: { id: blCourant.id },
        data: { statut: "RECU_SANS_ECART", dateReceptionConfirmee: new Date() },
      });
    }
  }

  return blCourant; // le dernier maillon, celui qui reste EN ATTENTE de confirmation par le vrai destinataire
}

// ---------------------------------------------------------------------------
// Cœur du traitement "valider" / "modifier" : ajuste éventuellement les
// quantités, livre ce qui est possible avec le stock local (FEFO), alerte en
// cas de rupture à la CAMEC, puis fait avancer la réquisition dans le
// circuit (clôture, remontée simple, ou scission par programme). Exportée
// pour être réutilisée par distribution.controller.js quand on relance
// l'envoi d'un reliquat une fois le stock reconstitué — pas de logique
// dupliquée, un seul chemin de vérité.
//
// IMPORTANT — règle métier (revue) : une réquisition NORMALE d'une
// formation sanitaire n'est traitée qu'une seule fois, au niveau GAS
// Moughataa, puis se clôture immédiatement (livraison complète ou
// partielle) — elle ne remonte JAMAIS au-delà. La même règle s'applique à
// la commande de réapprovisionnement d'un GAS Moughataa traitée par le GAS
// DRS : clôture immédiate, jamais de remontée vers CAMEC pour le compte du
// Moughataa. Seule la propre commande du GAS DRS vers CAMEC (pour son
// besoin régional) continue d'escalader via le GAS Programme national —
// c'est la seule voie légitime vers CAMEC hors exception géographique.
//
// EXCEPTION — établissement en approvisionnement direct CAMEC (champ
// approvisionnementDirectCamec) : sa réquisition suit TOUJOURS le circuit
// complet de validation jusqu'à la CAMEC, sans jamais bénéficier d'une
// livraison partielle aux niveaux intermédiaires (Moughataa, DRS) — ceux-ci
// ne vérifient même pas leur propre stock pour cette réquisition, elle les
// traverse intacte. Une fois à la CAMEC, la livraison se fait en cascade
// (voir livrerEnCascadeException) : chaque niveau intermédiaire est
// auto-confirmé, seul le dernier maillon vers l'établissement exception
// reste en attente de confirmation manuelle.
async function executerValidationOuModification({ etablissementId, utilisateurId, requisitionId, decision, lignes }) {
  const requisition = await prisma.requisition.findUnique({ where: { id: requisitionId } });
  if (!requisition || requisition.niveauActuelId !== etablissementId) {
    throw new ErreurMetier(404, "Réquisition introuvable à ce niveau.");
  }

  const etabActuel = await prisma.etablissement.findUnique({ where: { id: etablissementId } });

  if (Array.isArray(lignes)) {
    await Promise.all(
      lignes.map((l) =>
        prisma.requisitionLigne.updateMany({
          where: { id: l.requisitionLigneId, requisitionId },
          data: { quantiteValidee: l.quantiteValidee },
        })
      )
    );
  }

  const requisitionAJour = await prisma.requisition.findUnique({
    where: { id: requisitionId },
    include: { lignes: { include: { produit: true } } },
  });

  const demandeurEtab = await prisma.etablissement.findUnique({
    where: { id: requisitionAJour.etablissementDemandeurId },
  });
  const estException = demandeurEtab?.approvisionnementDirectCamec === true;

  const typeNotif = decision === "modifier" ? "MODIFIEE" : "VALIDEE";
  const etablissementPrecedent = await trouverEtablissementPrecedent(etabActuel, requisitionAJour);

  // Pour un établissement exception, aucun niveau intermédiaire (tout sauf
  // CAMEC) ne vérifie son propre stock — la réquisition les traverse
  // intacte, pour ne remonter que jusqu'à la CAMEC.
  const repartition = [];
  const attribueParProduit = new Map();
  for (const ligne of requisitionAJour.lignes) {
    let stockVerifie = false;
    let disponible = 0;
    if (!estException || etabActuel.type === "CAMEC") {
      stockVerifie = true;
      const stock = await prisma.stock.findUnique({
        where: { produitId_etablissementId: { produitId: ligne.produitId, etablissementId } },
      });
      disponible = stock ? stock.quantiteTotale : 0;
    }
    const dejaAttribue = attribueParProduit.get(ligne.produitId) || 0;
    const disponibleRestant = Math.max(0, disponible - dejaAttribue);
    const aLivrer = Math.min(ligne.quantiteValidee, disponibleRestant);
    attribueParProduit.set(ligne.produitId, dejaAttribue + aLivrer);
    const aRemonter = ligne.quantiteValidee - aLivrer;
    repartition.push({ ligne, aLivrer, aRemonter, disponible, stockVerifie });
  }

    // Besoin non satisfait : on garde, par ligne, le stock du niveau qui traite,
  // ce qui est livre et ce qui manque faute de stock (uniquement si le stock
  // a ete verifie a ce niveau). Sans effet sur le circuit en cas d'echec.
  try {
    await Promise.all(
      repartition
        .filter((r) => r.stockVerifie && !(r.ligne.quantiteValidee === 0 && r.ligne.quantiteLivree > 0))
        .map((r) =>
          prisma.requisitionLigne.update({
            where: { id: r.ligne.id },
            data: { stockAmontAuMoment: r.disponible, quantiteLivree: r.aLivrer, quantiteManquante: r.aRemonter },
          })
        )
    );
  } catch (e) {
    console.error("Enregistrement du besoin non satisfait impossible :", e.message);
  }

  const lignesALivrer = repartition.filter((r) => r.aLivrer > 0);
  const lignesARemonter = repartition.filter((r) => r.aRemonter > 0);

  let blGenere = null;
  if (lignesALivrer.length > 0) {
    if (estException && etabActuel.type === "CAMEC") {
      blGenere = await livrerEnCascadeException({
        etablissementCamecId: etablissementId,
        etablissementFinalId: requisitionAJour.etablissementDemandeurId,
        requisitionId: requisitionAJour.id,
        lignesALivrer: lignesALivrer.map(({ ligne, aLivrer }) => ({ produitId: ligne.produitId, quantite: aLivrer })),
        utilisateurId,
      });
    } else {
      const lignesBl = [];
      // Quantité réellement trouvée dans les lots physiques, par produit —
      // peut être inférieure à aLivrer si le stock agrégé (quantiteTotale)
      // s'est désynchronisé des lots réels (ex. données corrigées à la main,
      // ancien bug de mouvement de stock). On ne décrémente jamais le stock
      // au-delà de ce qui a été réellement prélevé, pour ne pas creuser
      // davantage cet écart à chaque livraison.
      const quantiteReelleParProduit = new Map();
      const dejaPrisParLot = new Map();
      for (const { ligne, aLivrer } of lignesALivrer) {
        const { lotsChoisis, quantiteNonCouverte } = await selectionnerLotFEFO(ligne.produitId, etablissementId, aLivrer, dejaPrisParLot);
        const quantiteReelle = lotsChoisis.reduce((acc, l) => acc + l.quantite, 0);
        quantiteReelleParProduit.set(ligne.produitId, (quantiteReelleParProduit.get(ligne.produitId) || 0) + quantiteReelle);
        for (const lotChoisi of lotsChoisis) {
          lignesBl.push({ produitId: ligne.produitId, lotId: lotChoisi.lotId, quantiteEnvoyee: lotChoisi.quantite });
          dejaPrisParLot.set(lotChoisi.lotId, (dejaPrisParLot.get(lotChoisi.lotId) || 0) + lotChoisi.quantite);
        }
        if (quantiteNonCouverte > 0) {
          console.error(
            `Écart stock agrégé / lots réels détecté : ${ligne.produitId} à l'établissement ${etablissementId} — ${quantiteNonCouverte} unité(s) attendue(s) introuvable(s) dans les lots réels.`
          );
        }
      }
      blGenere = await prisma.bordereauLivraison.create({
        data: {
          requisitionId: requisitionAJour.id,
          etablissementExpediteurId: etablissementId,
          etablissementDestinataireId: requisitionAJour.etablissementDemandeurId,
          statut: "ENVOYE",
          lignes: { create: lignesBl },
        },
        include: { lignes: true },
      });
      for (const lb of lignesBl) {
        await prisma.lot.update({ where: { id: lb.lotId }, data: { quantite: { decrement: lb.quantiteEnvoyee } } });
        await prisma.mouvementStock.create({
          data: {
            lotId: lb.lotId,
            type: "SORTIE",
            quantite: lb.quantiteEnvoyee,
            referenceType: "BL",
            referenceId: blGenere.id,
            utilisateurId,
          },
        });
      }
      for (const { ligne } of lignesALivrer) {
        const quantiteReelle = quantiteReelleParProduit.get(ligne.produitId) || 0;
        quantiteReelleParProduit.delete(ligne.produitId);
        if (quantiteReelle === 0) continue;
        await prisma.stock.update({
          where: { produitId_etablissementId: { produitId: ligne.produitId, etablissementId } },
          data: { quantiteTotale: { decrement: quantiteReelle } },
        });
        await recalculerStatutStock(ligne.produitId, etablissementId);
      }
    }

    // Alerte de rupture : uniquement quand c'est la CAMEC qui vient de
    // livrer et que son propre stock tombe à zéro pour ce produit. Fonctionne
    // identiquement pour une livraison en cascade, puisque le premier maillon
    // décrémente déjà le vrai stock CAMEC de la même façon.
    if (etabActuel.type === "CAMEC") {
      for (const { ligne } of lignesALivrer) {
        const stockActuel = await prisma.stock.findUnique({
          where: { produitId_etablissementId: { produitId: ligne.produitId, etablissementId } },
        });
        if (stockActuel && stockActuel.quantiteTotale <= 0) {
          const requisitionsEnCours = await prisma.requisition.findMany({
            where: {
              statut: { in: ["EN_ATTENTE", "REJETEE_POUR_CORRECTION"] },
              lignes: { some: { produitId: ligne.produitId } },
            },
            select: { etablissementDemandeurId: true },
            distinct: ["etablissementDemandeurId"],
          });
          for (const r of requisitionsEnCours) {
            await creerNotification({
              etablissementId: r.etablissementDemandeurId,
              etablissementAuteurId: etabActuel.id,
              type: "RUPTURE_STOCK",
              message: `Le produit "${ligne.produit.nom}" est en rupture à la CAMEC. Évite de le commander pour l'instant.`,
              produitId: ligne.produitId,
            });
          }
        }
      }
    }
  }

  if (lignesARemonter.length === 0) {
    const misAJour = await prisma.requisition.update({ where: { id: requisitionId }, data: { statut: "CLOTUREE" } });
    if (etablissementPrecedent) {
      await creerNotification({
        etablissementId: etablissementPrecedent.id,
        etablissementAuteurId: etabActuel.id,
        type: typeNotif,
        message:
          decision === "modifier"
            ? `La réquisition N°${requisitionAJour.numero} a été modifiée et entièrement livrée.`
            : `La réquisition N°${requisitionAJour.numero} a été validée et entièrement livrée.`,
        requisitionId,
      });
    }
    return { requisition: misAJour, bordereauLivraison: blGenere, livreeDirectement: true };
  }

  // -------------------------------------------------------------------------
  // Pas d'escalade dans deux cas précis (sauf établissement exception, qui
  // escalade toujours) : (1) GAS Moughataa traitant une réquisition normale
  // d'une formation sanitaire, (2) GAS DRS traitant la commande de
  // réapprovisionnement d'un GAS Moughataa. La propre commande du GAS DRS
  // vers CAMEC continue d'escalader normalement via le GAS Programme
  // national, plus bas dans cette fonction.
  // -------------------------------------------------------------------------
  let pasEscalade = false;
  if (!estException) {
    pasEscalade = etabActuel.type === "GAS_MOUGHATAA";
    if (etabActuel.type === "GAS_DRS") {
      pasEscalade = demandeurEtab?.type === "GAS_MOUGHATAA";
    }
  }

  if (pasEscalade) {
    await Promise.all(
      lignesARemonter.map(({ ligne, aRemonter }) =>
        prisma.requisitionLigne.update({
          where: { id: ligne.id },
          data: { quantiteValidee: ligne.quantiteValidee - aRemonter },
        })
      )
    );
    const misAJour = await prisma.requisition.update({ where: { id: requisitionId }, data: { statut: "CLOTUREE" } });
    if (etablissementPrecedent) {
      const detailEcarts = decrireEcarts(repartition);
      await creerNotification({
        etablissementId: etablissementPrecedent.id,
        etablissementAuteurId: etabActuel.id,
        type: typeNotif,
        message:
          lignesALivrer.length > 0
            ? `La réquisition N°${requisitionAJour.numero} a été livrée partiellement — ${detailEcarts}.`
            : `La réquisition N°${requisitionAJour.numero} n'a pas pu être livrée (stock insuffisant au ${etabActuel.type === "GAS_MOUGHATAA" ? "GAS Moughataa" : "GAS DRS"}) : ${detailEcarts}.`,
        requisitionId,
      });
    }
    return {
      requisition: misAJour,
      bordereauLivraison: blGenere,
      livreeDirectement: lignesALivrer.length > 0,
      partiel: lignesALivrer.length > 0,
      escalade: false,
    };
  }

  const indexActuel = ORDRE_CIRCUIT.indexOf(etabActuel.type);
  const typeSuivant = estException && etabActuel.type === "FORMATION_SANITAIRE" ? "GAS_PROGRAMME_NATIONAL" : ORDRE_CIRCUIT[indexActuel + 1];

  if (!typeSuivant) {
    // RELIQUAT_SANS_DOUBLON : toutes les lignes sont remises a jour (0 pour une ligne deja livree en entier).
    await Promise.all(
      repartition.map(({ ligne, aRemonter }) =>
        prisma.requisitionLigne.update({ where: { id: ligne.id }, data: { quantiteValidee: aRemonter } })
      )
    );
    const misAJour = await prisma.requisition.update({ where: { id: requisitionId }, data: { statut: "VALIDEE" } });
    if (etablissementPrecedent) {
      await creerNotification({
        etablissementId: etablissementPrecedent.id,
        etablissementAuteurId: etabActuel.id,
        type: typeNotif,
        message:
          `La r\u00e9quisition N\u00b0${requisitionAJour.numero} a \u00e9t\u00e9 ${decision === "modifier" ? "modifi\u00e9e" : "valid\u00e9e"} au dernier niveau du circuit. Stock insuffisant : ${decrireEcarts(repartition)}. Le reliquat reste en attente ; un rappel sera envoy\u00e9 d\u00e8s que du stock sera disponible \u00e0 la CAMEC.`,
        requisitionId,
      });
    }
    return { requisition: misAJour, bordereauLivraison: blGenere, livreeDirectement: lignesALivrer.length > 0 };
  }

  const groupes = new Map();
  if (typeSuivant === "GAS_PROGRAMME_NATIONAL") {
    for (const { ligne, aRemonter } of lignesARemonter) {
      const programmeId = ligne.produit.programmeId;
      const etabDest = await prisma.etablissement.findFirst({
        where: { type: "GAS_PROGRAMME_NATIONAL", programmeId },
      });
      if (!etabDest) {
        throw new ErreurMetier(500, `Aucun GAS Programme national trouvé pour le programme de ${ligne.produit.nom}.`);
      }
      if (!groupes.has(etabDest.id)) groupes.set(etabDest.id, { etablissement: etabDest, items: [] });
      groupes.get(etabDest.id).items.push({ ligne, aRemonter });
    }
  } else {
    const niveauSuivant = await prisma.etablissement.findFirst({
      where: {
        type: typeSuivant,
        ...(typeSuivant === "GAS_DRS" ? { drsId: etabActuel.drsId } : {}),
      },
    });
    groupes.set(niveauSuivant.id, { etablissement: niveauSuivant, items: lignesARemonter });
  }

  if (lignesALivrer.length === 0 && groupes.size === 1) {
    const [seulGroupe] = Array.from(groupes.values());
    const misAJour = await prisma.requisition.update({
      where: { id: requisitionId },
      data: { statut: "EN_ATTENTE", niveauActuelId: seulGroupe.etablissement.id },
    });
    if (etablissementPrecedent) {
      await creerNotification({
        etablissementId: etablissementPrecedent.id,
        etablissementAuteurId: etabActuel.id,
        type: typeNotif,
        message:
          decision === "modifier"
            ? `La réquisition N°${requisitionAJour.numero} a été modifiée et transmise à ${seulGroupe.etablissement.nom}.`
            : `La réquisition N°${requisitionAJour.numero} a été validée et transmise à ${seulGroupe.etablissement.nom}.`,
        requisitionId,
      });
    }
    return { requisition: misAJour, bordereauLivraison: null, livreeDirectement: false };
  }

  const requisitionsFilles = [];
  for (const { etablissement, items } of groupes.values()) {
    const fille = await prisma.requisition.create({
      data: {
        etablissementDemandeurId: requisitionAJour.etablissementDemandeurId,
        niveauActuelId: etablissement.id,
        statut: "EN_ATTENTE",
        justification: requisitionAJour.justification,
        requisitionParentId: requisitionAJour.id,
        lignes: {
          create: items.map(({ ligne, aRemonter }) => ({
            produitId: ligne.produitId,
            quantiteDemandee: aRemonter,
            quantiteValidee: aRemonter,
          })),
        },
      },
    });
    requisitionsFilles.push(fille);
  }

  const misAJour = await prisma.requisition.update({ where: { id: requisitionId }, data: { statut: "SCINDEE" } });

  if (etablissementPrecedent) {
    const nomsDestinations = Array.from(groupes.values())
      .map((g) => g.etablissement.nom)
      .join(", ");
    await creerNotification({
      etablissementId: etablissementPrecedent.id,
      etablissementAuteurId: etabActuel.id,
      type: "SCINDEE",
      message: `La réquisition N°${requisitionAJour.numero} a été scindée en ${requisitionsFilles.length} réquisition(s), envoyée(s) à : ${nomsDestinations}.`,
      requisitionId,
    });
  }

  return {
    requisition: misAJour,
    requisitionsFilles,
    bordereauLivraison: blGenere,
    livreeDirectement: lignesALivrer.length > 0,
    partiel: lignesALivrer.length > 0,
  };
}

// Association d'une requisition a un axe d'expedition (CAMEC) : la requisition
// reste a la CAMEC (VALIDEE), le stock ne bouge pas. La livraison reelle se fait
// au depart de l'axe, par le meme chemin que la validation (distribution).
async function associerRequisitionAAxe({ etabActuel, utilisateurId, requisitionId, axeId, decision, lignes }) {
  const axe = await prisma.axe.findUnique({ where: { id: axeId } });
  if (!axe || !axe.actif) throw new ErreurMetier(400, "Axe d'exp\u00e9dition introuvable ou inactif.");

  if (Array.isArray(lignes)) {
    await Promise.all(
      lignes.map((l) =>
        prisma.requisitionLigne.update({
          where: { id: l.requisitionLigneId },
          data: { quantiteValidee: l.quantiteValidee },
        })
      )
    );
  }

  const requisitionAJour = await prisma.requisition.findUnique({
    where: { id: requisitionId },
    include: { lignes: { include: { produit: true } } },
  });
  const misAJour = await prisma.requisition.update({
    where: { id: requisitionId },
    data: { statut: "VALIDEE", axeId: axe.id },
  });

  const etablissementPrecedent = await trouverEtablissementPrecedent(etabActuel, requisitionAJour);
  if (etablissementPrecedent) {
    await creerNotification({
      etablissementId: etablissementPrecedent.id,
      etablissementAuteurId: etabActuel.id,
      type: decision === "modifier" ? "MODIFIEE" : "VALIDEE",
      message: `La r\u00e9quisition N\u00b0${requisitionAJour.numero} a \u00e9t\u00e9 ${decision === "modifier" ? "modifi\u00e9e" : "valid\u00e9e"} par la CAMEC : exp\u00e9dition pr\u00e9vue avec l'axe ${axe.nom}.`,
      requisitionId,
    });
  }

  return { requisition: misAJour, axe: { id: axe.id, nom: axe.nom }, associeAAxe: true, bordereauLivraison: null, livreeDirectement: false };
}

async function traiterDecision(req, res) {
  const { etablissementId, role, utilisateurId } = req.utilisateur;
  const { id } = req.params;
  const { decision, lignes, axeId } = req.body;

  const requisition = await prisma.requisition.findUnique({ where: { id } });
  if (!requisition || requisition.niveauActuelId !== etablissementId) {
    return res.status(404).json({ erreur: "Réquisition introuvable à ce niveau." });
  }

  const etabActuel = await prisma.etablissement.findUnique({ where: { id: etablissementId } });

  if (etabActuel.type === "FORMATION_SANITAIRE" && !["RESPONSABLE_FORMATION_SANITAIRE", "MEDECIN_CHEF_CENTRE"].includes(role)) {
    return res.status(403).json({
      erreur: "Seul le responsable de la structure peut valider cette r\u00e9quisition.",
    });
  }

  if (decision === "rejeter") {
    if (role !== "GAS_PROGRAMME_NATIONAL") {
      return res.status(403).json({
        erreur: "Seul le GAS Programme national peut rejeter une réquisition (les autres niveaux valident ou modifient).",
      });
    }

    const requisitionAvecLignes = await prisma.requisition.findUnique({
      where: { id },
      include: { lignes: { include: { produit: true } } },
    });

    const etablissementPrecedent = await trouverEtablissementPrecedent(etabActuel, requisitionAvecLignes);
    if (!etablissementPrecedent) {
      return res.status(500).json({
        erreur: "Impossible de déterminer le GAS DRS à qui renvoyer cette réquisition.",
      });
    }

    const misAJour = await prisma.requisition.update({
      where: { id },
      data: { statut: "REJETEE_POUR_CORRECTION", niveauActuelId: etablissementPrecedent.id },
    });

    await creerNotification({
      etablissementId: etablissementPrecedent.id,
      etablissementAuteurId: etabActuel.id,
      type: "REJETEE_POUR_CORRECTION",
      message: `La réquisition N°${requisitionAvecLignes.numero} envoyée au GAS Programme national a été rejetée et nécessite une correction.`,
      requisitionId: id,
    });

    return res.json(misAJour);
  }

  if (axeId && (decision === "valider" || decision === "modifier")) {
    if (etabActuel.type !== "CAMEC") {
      return res.status(400).json({ erreur: "L'association \u00e0 un axe n'est possible qu'\u00e0 la CAMEC." });
    }
    try {
      const resultat = await associerRequisitionAAxe({ etabActuel, utilisateurId, requisitionId: id, axeId, decision, lignes });
      return res.json(resultat);
    } catch (erreur) {
      if (erreur instanceof ErreurMetier) {
        return res.status(erreur.statut).json({ erreur: erreur.message });
      }
      console.error("Erreur lors de l'association \u00e0 un axe :", erreur);
      return res.status(500).json({ erreur: "Erreur serveur lors de l'association \u00e0 un axe." });
    }
  }

  if (decision === "valider" || decision === "modifier") {
    try {
      const resultat = await executerValidationOuModification({
        etablissementId,
        utilisateurId,
        requisitionId: id,
        decision,
        lignes,
      });
      return res.json(resultat);
    } catch (erreur) {
      if (erreur instanceof ErreurMetier) {
        return res.status(erreur.statut).json({ erreur: erreur.message });
      }
      console.error("Erreur lors du traitement de la décision :", erreur);
      return res.status(500).json({ erreur: "Erreur serveur lors du traitement de la décision." });
    }
  }

  return res.status(400).json({ erreur: "Décision non reconnue." });
}

async function creerCommandeReapprovisionnement(req, res) {
  const { etablissementId, role } = req.utilisateur;
  const { lignes, justification } = req.body;

  if (!["GAS_MOUGHATAA", "GESTIONNAIRE_DRS"].includes(role)) {
    return res.status(403).json({
      erreur: "Seuls le GAS Moughataa et le GAS DRS peuvent passer une commande de réapprovisionnement.",
    });
  }

  const etablissement = await prisma.etablissement.findUnique({ where: { id: etablissementId } });

  let lignesACommander;
  if (Array.isArray(lignes) && lignes.length > 0) {
    lignesACommander = lignes.map((l) => ({ produitId: l.produitId, quantite: Number(l.quantite) }));
  } else {
    const suggestions = await calculerCommandeSuggereePourEtablissement(etablissementId);
    lignesACommander = suggestions
      .filter((s) => s.quantiteSuggeree > 0)
      .map((s) => ({ produitId: s.produitId, quantite: s.quantiteSuggeree }));
  }

  if (lignesACommander.length === 0) {
    return res.status(400).json({
      erreur: "Aucun produit à commander (aucun besoin détecté, ou aucune ligne fournie).",
    });
  }

  if (etablissement.type === "GAS_MOUGHATAA") {
    const gasDrs = await prisma.etablissement.findFirst({
      where: { type: "GAS_DRS", drsId: etablissement.drsId },
    });
    if (!gasDrs) {
      return res.status(500).json({ erreur: "Aucun GAS DRS trouvé pour ce Moughataa." });
    }

    const requisition = await prisma.requisition.create({
      data: {
        etablissementDemandeurId: etablissementId,
        niveauActuelId: gasDrs.id,
        statut: "EN_ATTENTE",
        justification: justification || "Commande de réapprovisionnement (GAS Moughataa)",
        lignes: {
          create: lignesACommander.map((l) => ({
            produitId: l.produitId,
            quantiteDemandee: l.quantite,
            quantiteValidee: l.quantite,
          })),
        },
      },
      include: { lignes: true },
    });

    return res.status(201).json({ etablissementNom: etablissement.nom, requisitions: [{ ...requisition, niveauActuel: { nom: gasDrs.nom } }] });
  }

  if (etablissement.type !== "GAS_DRS") {
    return res.status(500).json({ erreur: "Établissement incohérent pour ce rôle." });
  }

  const produitsInfo = await prisma.produit.findMany({
    where: { id: { in: lignesACommander.map((l) => l.produitId) } },
  });
  const produitParId = new Map(produitsInfo.map((p) => [p.id, p]));

  const groupes = new Map();
  for (const ligne of lignesACommander) {
    const produit = produitParId.get(ligne.produitId);
    const etabDest = await prisma.etablissement.findFirst({
      where: { type: "GAS_PROGRAMME_NATIONAL", programmeId: produit.programmeId },
    });
    if (!etabDest) {
      return res.status(500).json({
        erreur: `Aucun GAS Programme national trouvé pour le programme de ${produit.nom}.`,
      });
    }
    if (!groupes.has(etabDest.id)) groupes.set(etabDest.id, { etablissement: etabDest, items: [] });
    groupes.get(etabDest.id).items.push(ligne);
  }

  const requisitionsCreees = [];
  for (const { etablissement: etabDest, items } of groupes.values()) {
    const requisition = await prisma.requisition.create({
      data: {
        etablissementDemandeurId: etablissementId,
        niveauActuelId: etabDest.id,
        statut: "EN_ATTENTE",
        justification: justification || "Commande de réapprovisionnement (GAS DRS)",
        lignes: {
          create: items.map((l) => ({
            produitId: l.produitId,
            quantiteDemandee: l.quantite,
            quantiteValidee: l.quantite,
          })),
        },
      },
      include: { lignes: true },
    });
    requisitionsCreees.push({ ...requisition, niveauActuel: { nom: etabDest.nom } });
  }

  return res.status(201).json({ etablissementNom: etablissement.nom, requisitions: requisitionsCreees });
}

// Remonte à la racine de la famille d'une réquisition (elle a pu être
// scindée), puis redescend récursivement pour récupérer toute la famille —
// nécessaire pour la recherche par numéro, qui doit montrer le dossier
// complet même si le numéro saisi est celui d'une réquisition fille.
async function trouverFamilleRequisition(requisitionId) {
  let racine = await prisma.requisition.findUnique({ where: { id: requisitionId } });
  while (racine.requisitionParentId) {
    racine = await prisma.requisition.findUnique({ where: { id: racine.requisitionParentId } });
  }

  const famille = [racine];
  async function descendre(id) {
    const enfants = await prisma.requisition.findMany({ where: { requisitionParentId: id } });
    for (const enfant of enfants) {
      famille.push(enfant);
      await descendre(enfant.id);
    }
  }
  await descendre(racine.id);
  return famille;
}

// GET /requisitions/recherche/:numero
// Retrouve le dossier complet (réquisition, ses éventuelles scissions, et
// les BL liés) à partir du numéro. Accessible à tous les rôles, mais
// limité aux dossiers qui concernent l'établissement connecté — sa propre
// demande, un niveau qu'il a eu à traiter, ou un BL où il apparaît comme
// expéditeur ou destinataire. Admin et Auditeur voient tout.
//
// `produit` est aplati en chaîne (via aplatirLignes) à la fois sur les
// lignes de chaque réquisition ET sur les lignes de chaque bordereau de
// livraison lié — même convention que listerAValider / listerMesRequisitions.
async function rechercherParNumero(req, res) {
  const { etablissementId, role } = req.utilisateur;
  const numero = Number(req.params.numero);

  if (!numero || Number.isNaN(numero)) {
    return res.status(400).json({ erreur: "Numéro invalide." });
  }

  const cible = await prisma.requisition.findUnique({ where: { numero } });
  if (!cible) {
    return res.status(404).json({ erreur: "Aucune réquisition avec ce numéro." });
  }

  const famille = await trouverFamilleRequisition(cible.id);
  const familleIds = famille.map((f) => f.id);

  let autorise = role === "ADMIN" || role === "AUDITEUR";
  if (!autorise) {
    autorise = famille.some(
      (f) => f.etablissementDemandeurId === etablissementId || f.niveauActuelId === etablissementId
    );
  }
  if (!autorise) {
    const blLie = await prisma.bordereauLivraison.findFirst({
      where: {
        requisitionId: { in: familleIds },
        OR: [{ etablissementExpediteurId: etablissementId }, { etablissementDestinataireId: etablissementId }],
      },
    });
    autorise = !!blLie;
  }
  if (!autorise) {
    return res.status(403).json({ erreur: "Tu n'as pas accès à cette réquisition." });
  }

  const familleDetaillee = await prisma.requisition.findMany({
    where: { id: { in: familleIds } },
    include: {
      lignes: { include: { produit: true } },
      etablissementDemandeur: { select: { nom: true } },
      niveauActuel: { select: { nom: true } },
      bordereaux: {
        include: {
          lignes: { include: { produit: true } },
          etablissementExpediteur: { select: { nom: true } },
          etablissementDestinataire: { select: { nom: true } },
        },
      },
    },
    orderBy: { numero: "asc" },
  });

  const resultat = familleDetaillee.map((r) => ({
    ...r,
    lignes: aplatirLignes(r.lignes),
    bordereaux: r.bordereaux.map((bl) => ({
      ...bl,
      lignes: aplatirLignes(bl.lignes),
    })),
  }));

  return res.json(resultat);
}

module.exports = {
  creerRequisition,
  listerAValider,
  listerMesRequisitions,
  traiterDecision,
  creerCommandeReapprovisionnement,
  executerValidationOuModification,
  ErreurMetier,
  rechercherParNumero,
};