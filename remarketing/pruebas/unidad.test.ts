import assert from "node:assert/strict";
import { test } from "node:test";
import { Cifrado } from "../servidor/cifrado.js";
import { vencimientoDe } from "../servidor/limenka/cliente.js";
import { planear } from "../servidor/limenka/ventanas.js";
import { digitosDeTelefono } from "../servidor/rutas/datos.js";
import { ahoraEnMexico, esDia, finDeMes, sumarDias } from "../servidor/tiempo.js";

test("los tramos cubren todo el periodo, sin huecos ni encimes", () => {
  for (const [desde, hasta, notas] of [
    ["2019-01-01", "2026-12-30", "2026-10-01"], ["2026-12-15", "2026-12-15", null], ["2026-12-15", "2026-12-15", "2026-12-15"],
    ["2024-02-10", "2024-03-05", "2020-01-01"], ["2026-11-20", "2026-12-30", "2026-12-07"], ["2026-01-31", "2026-03-01", null],
  ] as const) {
    const t = planear(desde, hasta, notas).reverse();
    assert.equal(t[0]!.desde, desde);
    assert.equal(t.at(-1)!.hasta, hasta);
    for (let i = 0; i < t.length; i++) {
      assert.ok(t[i]!.desde <= t[i]!.hasta);
      if (i) assert.equal(t[i]!.desde, sumarDias(t[i - 1]!.hasta, 1));
      assert.equal(t[i]!.conNotas, notas !== null && t[i]!.desde >= notas, `${t[i]!.desde} con notas desde ${notas}`);
      if (!t[i]!.conNotas) assert.equal(t[i]!.desde.slice(0, 7), t[i]!.hasta.slice(0, 7));
    }
  }
  assert.equal(planear("2026-10-01", "2026-12-30", null)[0]!.hasta, "2026-12-30", "primero lo más reciente");
  assert.throws(() => planear("2026-12-02", "2026-12-01", null));
});

test("el día y la hora son los de la Ciudad de México", () => {
  assert.deepEqual(ahoraEnMexico(new Date("2026-12-31T05:59:00Z")), { dia: "2026-12-30", hora: 23 });
  assert.deepEqual(ahoraEnMexico(new Date("2026-12-31T06:00:00Z")), { dia: "2026-12-31", hora: 0 });
  assert.equal(finDeMes("2024-02-10"), "2024-02-29");
  assert.equal(sumarDias("2026-12-31", 1), "2027-01-01");
  assert.ok(esDia("2024-02-29"));
  for (const malo of ["2026-02-29", "2026-13-01", "28/12/2026", "2026-1-1", ""]) assert.ok(!esDia(malo), malo);
});

test("el token cifrado solo se abre con su clave", () => {
  const a = new Cifrado("a".repeat(32));
  const guardado = a.cifrar("secreto");
  assert.ok(!guardado.includes("secreto"));
  assert.notEqual(guardado, a.cifrar("secreto"));
  assert.equal(a.descifrar(guardado), "secreto");
  assert.throws(() => new Cifrado("b".repeat(32)).descifrar(guardado));
  assert.throws(() => a.descifrar(guardado.slice(0, -4) + "AAAA"));
});

test("lee el vencimiento del token sin confiar en su forma", () => {
  const cuerpo = Buffer.from(JSON.stringify({ exp: 1_800_000_000 })).toString("base64url");
  assert.equal(vencimientoDe(`x.${cuerpo}.y`)?.toISOString(), "2027-01-15T08:00:00.000Z");
  for (const raro of ["", "abc", "a.b.c", `x.${Buffer.from("{}").toString("base64url")}.y`]) assert.equal(vencimientoDe(raro), null);
});

test("distingue un teléfono de un folio", () => {
  assert.equal(digitosDeTelefono("55 1234-5678"), "%5512345678%");
  assert.equal(digitosDeTelefono("+52 1 55 1234 5678"), "%5512345678%");
  assert.equal(digitosDeTelefono("525512345678"), "%5512345678%");
  for (const no of ["MART-1675", "Dr. Pérez", "12", "ECO2 5555"]) assert.equal(digitosDeTelefono(no), null, no);
});
