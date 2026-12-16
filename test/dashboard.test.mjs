import test from "node:test";
import assert from "node:assert/strict";
import { createApp } from "../src/app.js";
import { LibraryStore } from "../src/db.js";

const SECRET = "dashboard-test-secret-123";
const makeRecord = (id, peerId, msgId, title, fileName, size, duration, date, artist = "Test Artist") => ({
  id, peerId, msgId, title, artist, album: "Test Album", fileName,
  mime: fileName.endsWith(".flac") ? "audio/flac" : "application/octet-stream",
  size, duration, date, hay: title.toLowerCase()
});

function fixture() {
  const records = new Map([
    ["1_1", makeRecord("1_1","1",1,"Alpha","01-alpha.flac",100,10,1000)],
    ["1_2", makeRecord("1_2","1",2,"Beta","02-beta.xyz",200,20,2000)],
    ["1_3", makeRecord("1_3","1",3,"Gamma","03-gamma.wav",300,30,3000)],
    ["2_1", makeRecord("2_1","2",1,"Alpha","alpha-copy.flac",100,10,1100)],
    ["2_2", makeRecord("2_2","2",2,"Delta","delta.mp3",400,40,4000)],
    ["2_3", makeRecord("2_3","2",3,"Epsilon","epsilon.unknown",500,50,5000)]
  ]);
  // Backed by a real SQLite store, so these tests exercise the same queries as production.
  const store = new LibraryStore(":memory:");
  for (const rec of records.values()) store.addRecord(rec);
  let scanCalls = 0;
  const channels = [
    {ref:"@demoone",peerId:"1",telegramId:"-1001",title:"Demo One",username:"demoone"},
    {ref:"@demotwo",peerId:"2",telegramId:"-1002",title:"Demo Two",username:"demotwo"}
  ];
  const source = {
    ready:true, store, channels, client:{connected:true}, scanProgress:{active:false,percent:100,message:"Complete"},
    snapshotSaved:true, snapshotRestored:true, snapshotImportBytes:1234,
    // Test-only view of the store with the Map-like calls these tests use.
    records:{ has:id=>store.has(id), get:id=>store.get(id), set:(id,rec)=>store.addRecord(rec) },
    get size(){return store.count;},
    get totalBytes(){return store.bytes;},
    listChannels(){return channels;},
    getRecord(id){return store.get(id);},
    listSongs(filters,list){return store.listSongs(filters,list);},
    channelStats(){return store.channelStats();},
    duplicateCandidates(n){return store.duplicateCandidates(n);},
    idsByFormat(f){return store.idsByFormat(f);},
    async search(q){return store.searchLocal(q);},
    async get(id){return store.get(id);},
    async *stream(id,start,end){const rec=store.get(id);if(!rec)return;yield Buffer.alloc(Math.max(0,Math.min(end-start+1,rec.size)),7);},
    async deleteIndexed(ids){const removed=store.removeMany(ids);return {removed,indexedSongsRemaining:store.count};},
    async reindexRecords(ids){return {indexed:ids.length,missing:0,indexedSongs:store.count};},
    async addChannel(ref,initialMode){return {added:true,ref,peerId:"3",title:"Added Channel",initialMode};},
    async removeChannel(ref){return {removed:true,ref,removedSongs:0,indexedSongsRemaining:store.count};},
    indexAll(){scanCalls++;return Promise.resolve();},
    get scanCalls(){return scanCalls;}
  };
  return source;
}

const source = fixture();
const app = createApp(source,{secret:SECRET,mediaSecret:"m".repeat(32),publicUrl:""});
let server,base;
test.before(async()=>{await new Promise(resolve=>(server=app.listen(0,resolve)));base="http://127.0.0.1:"+server.address().port;});
test.after(()=>server.close());
const url=(path)=>base+"/"+SECRET+"/admin/"+path;

test("dashboard page and stats endpoint load",async()=>{
  const page=await fetch(base+"/"+SECRET+"/manage");
  assert.equal(page.status,200);
  const html=await page.text();
  for(const id of ["songSearch","songFormat","songSource","songSort","clearSongFilters","selectPage","reindexSelected","deleteSelected","findDuplicates","exportSongs","exportSongsJson","deleteFormat"]) assert.ok(html.includes('id="'+id+'"'),"missing UI control "+id);
  const stats=await fetch(url("stats")).then(r=>r.json());
  assert.equal(stats.indexedSongs,6);
  assert.equal(stats.indexedBytes,1600);
  assert.equal(stats.telegramConnected,true);
  assert.equal(stats.snapshotSaved,true);
  assert.equal(stats.snapshotRestored,true);
  assert.equal(stats.snapshotImportBytes,1234);
  assert.equal(stats.indexSource,"Saved Messages export");
});

test("source list shows resolved names and per-source counts",async()=>{
  const out=await fetch(url("channels")).then(r=>r.json());
  assert.equal(out.channels.length,2);
  assert.equal(out.channels[0].title,"Demo One");
  assert.equal(out.channels[0].songs,3);
  assert.equal(out.channels[1].bytes,1000);
});

test("library supports search, source, size, duration, and format filters",async()=>{
  const search=await fetch(url("songs?q=alpha")).then(r=>r.json());
  assert.equal(search.total,2);
  assert.equal(search.indexSource,"Saved Messages export");
  assert.equal(search.snapshotRestored,true);
  assert.equal(search.songs.some(row=>Object.hasOwn(row,"rec")),false);
  const sourceFilter=await fetch(url("songs?source=1")).then(r=>r.json());
  assert.equal(sourceFilter.total,3);
  const sizeFilter=await fetch(url("songs?minSize=250&maxSize=450")).then(r=>r.json());
  assert.deepEqual(sizeFilter.songs.map(r=>r.id),["2_2","1_3"]);
  const durationFilter=await fetch(url("songs?minDuration=30")).then(r=>r.json());
  assert.equal(durationFilter.total,3);
  const flac=await fetch(url("songs?format=flac")).then(r=>r.json());
  assert.equal(flac.total,2);
  const other=await fetch(url("songs?format=other")).then(r=>r.json());
  assert.deepEqual(other.songs.map(r=>r.id),["1_2","2_3"]);
});

test("library sorting and pagination work, including filename sort",async()=>{
  const newest=await fetch(url("songs?sort=newest&page=1&limit=2")).then(r=>r.json());
  assert.equal(newest.total,6);
  assert.equal(newest.pages,3);
  assert.deepEqual(newest.songs.map(r=>r.id),["2_3","2_2"]);
  const oldest=await fetch(url("songs?sort=oldest&page=1&limit=2")).then(r=>r.json());
  assert.deepEqual(oldest.songs.map(r=>r.id),["1_1","2_1"]);
  const filename=await fetch(url("songs?sort=filename")).then(r=>r.json());
  assert.equal(filename.songs[0].fileName,"01-alpha.flac");
});

test("song details and Telegram message link resolve",async()=>{
  const details=await fetch(url("songs/1_1")).then(r=>r.json());
  assert.equal(details.source,"Demo One");
  assert.equal(details.format,"flac");
  assert.equal(details.telegramMessageUrl,"https://t.me/demoone/1");
});

test("stream test checks Telegram bytes and reports missing songs",async()=>{
  const ok=await fetch(url("songs/1_1/test"),{method:"POST"}).then(r=>r.json());
  assert.equal(ok.ok,true);
  assert.equal(ok.bytesTested,100);
  assert.equal((await fetch(url("songs/missing/test"),{method:"POST"})).status,404);
});

test("duplicate finder returns candidates without deleting entries",async()=>{
  const out=await fetch(url("duplicates")).then(r=>r.json());
  assert.equal(out.totalGroups,1);
  assert.equal(out.totalEntries,2);
  assert.equal(source.size,6);
});

test("selected and format deletion remove only requested index entries",async()=>{
  const one=await fetch(url("songs"),{method:"DELETE",headers:{"content-type":"application/json"},body:JSON.stringify({ids:["1_2"]})}).then(r=>r.json());
  assert.equal(one.removed,1);
  assert.equal(source.records.has("1_2"),false);
  const byFormat=await fetch(url("songs"),{method:"DELETE",headers:{"content-type":"application/json"},body:JSON.stringify({format:"other"})}).then(r=>r.json());
  assert.equal(byFormat.removed,1);
  assert.equal(source.records.has("2_3"),false);
  assert.equal(source.records.has("1_1"),true);
});

test("re-index, scan, add source and remove source actions are wired",async()=>{
  const reindex=await fetch(url("songs/reindex"),{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({ids:["1_1","2_1"]})}).then(r=>r.json());
  assert.equal(reindex.indexed,2);
  const scan=await fetch(url("scan"),{method:"POST"}).then(r=>r.json());
  assert.equal(scan.started,true);
  assert.equal(source.scanCalls,1);
  const add=await fetch(url("channels"),{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({channel:"@added",initialMode:"all"})});
  assert.equal(add.status,201);
  assert.equal((await add.json()).added,true);
  const remove=await fetch(url("channels/3"),{method:"DELETE"}).then(r=>r.json());
  assert.equal(remove.removed,true);
});

test("invalid credentials are rejected and oversized re-index requests are bounded",async()=>{
  assert.equal((await fetch(base+"/wrong/admin/songs")).status,404);
  const tooMany=await fetch(url("songs/reindex"),{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({ids:Array.from({length:501},(_,i)=>String(i))})});
  assert.equal(tooMany.status,400);
});

test("library advertises every supported audio format",async()=>{
  const out=await fetch(url("songs")).then(r=>r.json());
  assert.deepEqual(out.formats,["all","flac","aac","wav","mp3","opus","m4a","ogg","wma","aif","aiff","other"]);
});

test("manager browser script parses and CSV uses real row separators",async()=>{
  const html=await fetch(base+"/"+SECRET+"/manage").then(r=>r.text());
  const start=html.indexOf("<script>")+8;
  const end=html.indexOf("</script>",start);
  const script=html.slice(start,end);
  assert.ok(start>=8 && end>start,"manager script exists");
  assert.doesNotThrow(()=>new Function(script));
  assert.ok(script.includes('.join("\\n")'),"CSV rows are separated by newline characters");
});

test("each supported audio format filter returns only its own format",async()=>{
  const src=fixture();
  for(const [i,ext] of ["aac","opus","m4a","ogg","wma","aif","aiff"].entries()){
    const id="1_"+(100+i);
    src.records.set(id,makeRecord(id,"1",100+i,"Format "+ext,"track."+ext,600+i,60+i,6000+i));
  }
  const local=createApp(src,{secret:SECRET,mediaSecret:"m".repeat(32),publicUrl:""});
  const srv=await new Promise(resolve=>{const x=local.listen(0,()=>resolve(x));});
  try{
    const root="http://127.0.0.1:"+srv.address().port+"/"+SECRET+"/admin/songs?format=";
    for(const ext of ["flac","aac","wav","mp3","opus","m4a","ogg","wma","aif","aiff"]){
      const out=await fetch(root+ext).then(r=>r.json());
      assert.ok(out.total>0,ext+" should return records");
      assert.ok(out.songs.every(song=>song.format===ext),ext+" filter must not leak other formats");
    }
  }finally{await new Promise(resolve=>srv.close(resolve));}
});
