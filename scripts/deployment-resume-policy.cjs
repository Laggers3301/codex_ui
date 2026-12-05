// A restart is not authority to revive a user stop or a completed turn.
function userStopped(turn, state) {
  return state?.stopRequestedTurnId === turn.turnId ||
    state?.interruption?.turnId === turn.turnId &&
    (state.interruption.source === 'user' || state.error?.source === 'user' || state.error?.code === 'user_stopped');
}
function interruptedByDeployment(turn, state) {
  return !!state && !userStopped(turn, state) && state.error?.code === 'backend_restarted' && state.interruption?.turnId === turn.turnId;
}
module.exports = { userStopped, interruptedByDeployment };
