-- Renomme le niveau UPEC_COMMUNAUTAIRE en UNITE (CTA, UPEC, PTME, CDT...).
-- Les etablissements deja classes UPEC_COMMUNAUTAIRE deviennent UNITE.
ALTER TYPE "NiveauFosa" RENAME VALUE 'UPEC_COMMUNAUTAIRE' TO 'UNITE';
