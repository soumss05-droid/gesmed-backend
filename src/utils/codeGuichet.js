// Regles du "code guichet" pour les dispensations a un patient.
//  - Code obligatoire pour : les ARV, le cotrimoxazole et le TPT
//    (a etendre plus tard aux hepatites, a la TB et au paludisme).
//  - Autres produits : code facultatif ; vide => "Sans code".
//  - Un patient n'est jamais enregistre sous un nom : le champ est un code ou rien.
//  - Le code vient du logiciel de donnees : lettres majuscules, chiffres et tiret,
//    3 a 20 caracteres, avec au moins un chiffre.
//  - Les autres types de beneficiaires (laboratoire, maternite, service) restent en texte libre.
const CATEGORIES_A_CODE = ["arv", "tb - traitement preventif"];
const PRODUITS_A_CODE = ["cotrimoxazole"];
const FORMAT_CODE = /^(?=.*\d)[A-Z0-9-]{3,20}$/;
const SANS_CODE = "Sans code";

function normaliser(texte) {
  return String(texte || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
}

function produitACode(produit) {
  const categorie = normaliser(produit.categorie);
  const nom = normaliser(produit.nom);
  return (
    CATEGORIES_A_CODE.some((p) => categorie.startsWith(p)) ||
    PRODUITS_A_CODE.some((p) => nom.includes(p))
  );
}

async function resoudreBeneficiaire(prisma, produitIds, typeBeneficiaire, beneficiaire) {
  const saisi = String(beneficiaire === undefined || beneficiaire === null ? "" : beneficiaire).trim();
  if (typeBeneficiaire !== "PATIENT") return { beneficiaire: saisi };

  const code = saisi.toUpperCase();
  const produits = await prisma.produit.findMany({
    where: { id: { in: produitIds } },
    select: { categorie: true, nom: true },
  });
  const exigeCode = produits.some((p) => produitACode(p));

  if (exigeCode) {
    if (!FORMAT_CODE.test(code)) {
      return { erreur: "Le code du patient est obligatoire pour les ARV, le cotrimoxazole et le TPT (lettres majuscules, chiffres et tiret, 3 \u00e0 20 caract\u00e8res, avec au moins un chiffre)." };
    }
    return { beneficiaire: code };
  }
  if (code === "") return { beneficiaire: SANS_CODE };
  if (!FORMAT_CODE.test(code)) {
    return { erreur: "Pour un patient, saisissez son code (avec au moins un chiffre) ou laissez le champ vide. N'\u00e9crivez pas le nom." };
  }
  return { beneficiaire: code };
}

module.exports = { resoudreBeneficiaire, CATEGORIES_A_CODE, PRODUITS_A_CODE, FORMAT_CODE, SANS_CODE };
