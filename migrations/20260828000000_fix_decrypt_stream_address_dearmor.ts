/**
 * Fix decrypt_stream_address to dearmor ASCII-armored PGP text before calling
 * pgp_sym_decrypt(bytea, text).
 *
 * Previously decrypt_stream_address passed the `text` column directly to
 * pgp_sym_decrypt(value, key), which fails in PostgreSQL because pgp_sym_decrypt
 * expects `bytea` rather than ASCII-armored `text`.
 */
import type { MigrationBuilder } from 'node-pg-migrate';

export async function up(pgm: MigrationBuilder): Promise<void> {
  pgm.sql(`
    CREATE OR REPLACE FUNCTION decrypt_stream_address(
      value text,
      current_key text,
      previous_key text DEFAULT NULL
    ) RETURNS text AS $$
    DECLARE
      decrypted text;
    BEGIN
      IF value IS NULL THEN
        RETURN NULL;
      END IF;

      IF value LIKE '-----BEGIN PGP MESSAGE-----%' THEN
        BEGIN
          decrypted := pgp_sym_decrypt(dearmor(value), current_key);
          RETURN decrypted;
        EXCEPTION WHEN others THEN
          IF previous_key IS NOT NULL THEN
            decrypted := pgp_sym_decrypt(dearmor(value), previous_key);
            RETURN decrypted;
          END IF;
          RAISE;
        END;
      END IF;

      RETURN value;
    END;
    $$ LANGUAGE plpgsql IMMUTABLE;
  `);
}

export async function down(pgm: MigrationBuilder): Promise<void> {
  pgm.sql(`
    CREATE OR REPLACE FUNCTION decrypt_stream_address(
      value text,
      current_key text,
      previous_key text DEFAULT NULL
    ) RETURNS text AS $$
    DECLARE
      decrypted text;
    BEGIN
      IF value IS NULL THEN
        RETURN NULL;
      END IF;

      IF value LIKE '-----BEGIN PGP MESSAGE-----%' THEN
        BEGIN
          decrypted := pgp_sym_decrypt(value, current_key);
          RETURN decrypted;
        EXCEPTION WHEN others THEN
          IF previous_key IS NOT NULL THEN
            decrypted := pgp_sym_decrypt(value, previous_key);
            RETURN decrypted;
          END IF;
          RAISE;
        END;
      END IF;

      RETURN value;
    END;
    $$ LANGUAGE plpgsql IMMUTABLE;
  `);
}
