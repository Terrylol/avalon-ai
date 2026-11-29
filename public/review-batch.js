// 单角色与整局复盘共用同一串行流程；已完成角色由当前页面记录，不写入档案。
export async function runReviewBatch({
  reviewId,
  actors,
  completedActors = [],
  configFor,
  request,
  onProgress = () => {},
}) {
  const remaining = [...new Set(actors)].filter(
    (actor) => !completedActors.includes(actor),
  );
  const tasks = remaining.map((actor) => {
    const config = structuredClone(configFor(actor));
    if (!config?.baseUrl || !config.apiKey || !config.model)
      throw new Error(`请先填写 ${actor + 1} 号座位或全局的接口、Key 和模型。`);
    return { actor, config };
  });
  const result = {
    completed: [],
    failed: [],
    skipped: actors.length - remaining.length,
  };
  for (const { actor, config } of tasks) {
    await onProgress({
      actor,
      total: tasks.length,
      done: result.completed.length + result.failed.length,
      status: "running",
    });
    let failure, analysis;
    try {
      analysis = await request(
        `reviews/${encodeURIComponent(reviewId)}/analyze`,
        {
          method: "POST",
          body: { actor, config },
        },
      );
    } catch (error) {
      failure = error.message;
    }
    if (failure) result.failed.push({ actor, error: failure });
    else result.completed.push(actor);
    await onProgress({
      actor,
      total: tasks.length,
      done: result.completed.length + result.failed.length,
      status: failure ? "failed" : "success",
      error: failure,
      analysis,
    });
  }
  return result;
}
