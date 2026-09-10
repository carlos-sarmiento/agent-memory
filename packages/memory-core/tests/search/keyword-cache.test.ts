import { DatabaseSync } from 'node:sqlite';
import { expect, it } from 'vitest';
import { KeywordReadCache } from '../../src/search/keyword-cache.js';
it('isolates scopes and generations and never shares mutable result objects',()=>{
  const db=new DatabaseSync(':memory:');db.exec("CREATE TABLE probe(value TEXT); INSERT INTO probe VALUES ('alpha')");
  const cache=new KeywordReadCache(db);
  try{
    const a=cache.scoped('one',['a'],['alpha']);
    const first=a.prepare('SELECT value FROM probe').all();first[0]!.value='changed by caller';
    expect(a.prepare('SELECT value FROM probe').all()[0]!.value).toBe('alpha');
    db.exec("UPDATE probe SET value='beta'");
    expect(cache.scoped('one',['b'],['alpha']).prepare('SELECT value FROM probe').all()[0]!.value).toBe('beta');
    expect(cache.scoped('one',['a'],['beta']).prepare('SELECT value FROM probe').all()[0]!.value).toBe('beta');
    expect(cache.scoped('two',['a'],['alpha']).prepare('SELECT value FROM probe').all()[0]!.value).toBe('beta');
  }finally{db.close();}
});
it('does not cache a result larger than its memory budget',()=>{
  const db=new DatabaseSync(':memory:');db.exec("CREATE TABLE probe(value TEXT); INSERT INTO probe VALUES ('alpha')");
  try{
    const view=new KeywordReadCache(db,1).scoped('same',['a'],[]);
    expect(view.prepare('SELECT value FROM probe').all()[0]!.value).toBe('alpha');
    db.exec("UPDATE probe SET value='beta'");
    expect(view.prepare('SELECT value FROM probe').all()[0]!.value).toBe('beta');
  }finally{db.close();}
});
