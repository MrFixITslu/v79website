import test from "node:test";
import assert from "node:assert/strict";
import {hubBackchannelUrl} from "../server/hub-sso";
test("staging accepts only its internal Hub, and production rejects staging",()=>{
 assert.equal(hubBackchannelUrl("http://hub:3040","staging").origin,"http://hub:3040");
 for(const url of ["https://hub.v79sl.com","http://v79-hub:3040","http://hub:3041","http://hub:3040/path","http://x@hub:3040","http://hub:3040/?x=y",""])assert.throws(()=>hubBackchannelUrl(url,"staging"));
 assert.throws(()=>hubBackchannelUrl("http://hub:3040","production"));
 assert.throws(()=>hubBackchannelUrl("https://hub.v79sl.com","unknown"));
});
