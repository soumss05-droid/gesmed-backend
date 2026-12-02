// Regles du "code guichet" pour les dispensations a un patient.
//  - VIH, hepatites (programme SIDA_HEP) et tuberculose (TB) : code obligatoire, 3 a 15 chiffres.
//  - Autres programmes (paludisme, etc.) : code facultatif ; vide => "Sans code".
//  - Un patient n'est jamais enregistre sous un nom : le champ est un code en chiffres ou rien.
//  - Les autres types de beneficiaires (laboratoire, maternite, service) restent en texte libre.
const PROGRAMMES_A_CODE = ["SIDA_HEP", "TB"];
const FORMAT_CODE = /^\d{3,15}$/;
const SANS_CODE = "Sans code";

async function resoudreBeneficiaire(prisma, produitIds, typeBeneficiaire, beneficiaire) {
  const saisi = String(beneficiaire === undefined || beneficiaire === null ? "" : beneficiaire).trim();
  if (typeBeneficiaire !== "PATIENT") return { beneficiaire: saisi };

  const produits = await prisma.produit.findMany({
    where: { id: { in: produitIds } },
    select: { programmeId: true },
  });
  const idsProgrammes = Array.from(new Set(produits.map((p) => p.programmeId).filter(Boolean)));
  const programmes = idsProgrammes.length
    ? await prisma.programme.findMany({ where: { id: { in: idsProgrammes } }, select: { code: true } })
    : [];
  const exigeCode = programmes.some((p) => PROGRAMMES_A_CODE.includes(p.code));

  if (exigeCode) {
    if (!FORMAT_CODE.test(saisi)) {
      return { erreur: "Le code guichet (3 \u00e0 15 chiffres) est obligatoire pour les produits VIH, h\u00e9patites et tuberculose." };
    }
    return { beneficiaire: saisi };
  }
  if (saisi === "") return { beneficiaire: SANS_CODE };
  if (!FORMAT_CODE.test(saisi)) {
    return { erreur: "Pour un patient, saisissez un code guichet (3 \u00e0 15 chiffres) ou laissez le champ vide. N'\u00e9crivez pas le nom." };
  }
  return { beneficiaire: saisi };
}

module.exports = { resoudreBeneficiaire, PROGRAMMES_A_CODE, FORMAT_CODE, SANS_CODE };
