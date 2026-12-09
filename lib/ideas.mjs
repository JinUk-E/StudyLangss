import { randomUUID } from 'node:crypto';
import { assert } from './validation.mjs';

// Images live alongside the owner's private chat database and are never served as static files.
export function createIdeas(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS ideas (id TEXT PRIMARY KEY, title TEXT NOT NULL, content TEXT NOT NULL, project TEXT NOT NULL, createdAt TEXT NOT NULL, updatedAt TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS idea_images (id TEXT PRIMARY KEY, ideaId TEXT NOT NULL REFERENCES ideas(id) ON DELETE CASCADE, mime TEXT NOT NULL, bytes BLOB NOT NULL, createdAt TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS idea_images_parent ON idea_images(ideaId);
    CREATE TABLE IF NOT EXISTS idea_imports (source TEXT PRIMARY KEY, ideaId TEXT NOT NULL REFERENCES ideas(id) ON DELETE CASCADE);`);
  const get = id => db.prepare('SELECT * FROM ideas WHERE id=?').get(id);
  const api = {
    list(query='') {
      assert(typeof query==='string' && query.length<=160,'검색어가 너무 깁니다.');
      const term='%'+query.replace(/[\\%_]/g,'\\$&')+'%';
      return db.prepare("SELECT id,title,content,project,createdAt,updatedAt,(SELECT COUNT(*) FROM idea_images WHERE ideaId=ideas.id) AS imageCount FROM ideas WHERE title LIKE ? ESCAPE '\\' OR content LIKE ? ESCAPE '\\' OR project LIKE ? ESCAPE '\\' ORDER BY updatedAt DESC LIMIT 100").all(term,term,term);
    },
    get(id) { const item=get(id); assert(item,'아이디어를 찾을 수 없습니다.',404); return {...item,images:db.prepare('SELECT id,mime,createdAt FROM idea_images WHERE ideaId=? ORDER BY createdAt').all(id)}; },
    create(input) {
      assert(typeof input.title==='string' && input.title.trim().length>0 && input.title.length<=160,'제목은 1~160자로 입력하세요.');
      assert(typeof input.content==='string' && input.content.length<=12000,'내용은 12,000자까지 입력하세요.');
      assert(typeof (input.project??'')==='string' && (input.project??'').length<=160,'프로젝트 이름이 너무 깁니다.');
      const id=randomUUID(),now=new Date().toISOString();db.prepare('INSERT INTO ideas VALUES (?,?,?,?,?,?)').run(id,input.title.trim(),input.content,input.project?.trim()||'',now,now);return {saved:true,item:get(id)};
    },
    addImage(id, image) {
      assert(get(id),'아이디어를 찾을 수 없습니다.',404);
      assert(typeof image==='string' && image.length<=2800000,'이미지는 2MB 이하로 선택하세요.');
      const match=/^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/]+={0,2})$/.exec(image);assert(match,'PNG, JPEG 또는 WebP 이미지만 사용할 수 있습니다.');
      const bytes=Buffer.from(match[2],'base64');assert(bytes.length>0&&bytes.length<=2097152,'이미지는 2MB 이하로 선택하세요.');
      const ok=match[1]==='image/png'?bytes.subarray(0,8).equals(Buffer.from('89504e470d0a1a0a','hex')):match[1]==='image/jpeg'?bytes.subarray(0,3).equals(Buffer.from('ffd8ff','hex')):bytes.subarray(0,4).toString()==='RIFF'&&bytes.subarray(8,12).toString()==='WEBP';assert(ok,'올바른 이미지 파일이 아닙니다.');
      const imageId=randomUUID(),now=new Date().toISOString(); db.prepare('INSERT INTO idea_images VALUES (?,?,?,?,?)').run(imageId,id,match[1],bytes,now);db.prepare('UPDATE ideas SET updatedAt=? WHERE id=?').run(now,id);return {saved:true,id:imageId};
    },
    importImage(source,input,image) {
      assert(typeof source==='string' && source.length<=100,'가져오기 정보가 올바르지 않습니다.');
      const previous=db.prepare('SELECT ideaId FROM idea_imports WHERE source=?').get(source);
      if(previous)return {saved:true,duplicate:true,item:get(previous.ideaId)};
      db.exec('BEGIN IMMEDIATE');
      try { const result=api.create(input);api.addImage(result.item.id,image);db.prepare('INSERT INTO idea_imports VALUES (?,?)').run(source,result.item.id);db.exec('COMMIT');return result; }
      catch(error) {db.exec('ROLLBACK');throw error;}
    },
    image(id) {return db.prepare('SELECT mime,bytes FROM idea_images WHERE id=?').get(id);},
    remove(id) {assert(get(id),'아이디어를 찾을 수 없습니다.',404);db.prepare('DELETE FROM ideas WHERE id=?').run(id);return {deleted:true};}
  };
  return api;
}
