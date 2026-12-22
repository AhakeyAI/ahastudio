export async function publishC2Version({surfaces,catalog,changed,foreground},id,expectedViewId,files){
  const version=surfaces.archive.capture(id,files)
  if(foreground()&&surfaces.active[id]?.id===expectedViewId)await surfaces.switch(id,'latest',files)
  else{surfaces.latest[id]=version.id;surfaces.refresh(id)}
  catalog.product(id).latest=surfaces.latest[id]
  catalog.product(id).lastKey=surfaces.latest[id]
  catalog.save()
  await catalog.flush()
  changed()
}
export async function revertC2Version({surfaces,catalog,changed,foreground},id,expectedViewId,baseId){
  const files=surfaces.archive.open(id,baseId).files
  if(foreground()&&surfaces.active[id]?.id===expectedViewId)await surfaces.switch(id,'latest',files)
  else{surfaces.latest[id]=baseId;surfaces.refresh(id)}
  catalog.product(id).latest=surfaces.latest[id]
  catalog.product(id).lastKey=surfaces.latest[id]
  catalog.save()
  await catalog.flush()
  changed()
}
