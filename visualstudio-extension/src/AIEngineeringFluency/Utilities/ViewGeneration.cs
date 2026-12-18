namespace AIEngineeringFluency.Utilities
{
    /// <summary>
    /// Tells a slow page load whether the user has changed view since it started.
    /// <para>
    /// A load reads <see cref="Current"/> before it starts waiting (on the CLI, which can take
    /// minutes) and checks <see cref="IsCurrent"/> before it shows its result. Every view change
    /// calls <see cref="Advance"/>, so a load the user has navigated away from finds its token
    /// outdated, including when they are back on the view it was started from, which comparing
    /// view names would miss. Used from the UI thread only.
    /// </para>
    /// </summary>
    internal sealed class ViewGeneration
    {
        /// <summary>The token for a load that starts now.</summary>
        public int Current { get; private set; }

        /// <summary>Records a view change, outdating every token handed out before it.</summary>
        public void Advance() => Current++;

        /// <summary>True while no view change has happened since <paramref name="token"/> was read.</summary>
        public bool IsCurrent(int token) => token == Current;
    }
}
